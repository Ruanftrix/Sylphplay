// Sylphplay 主进程 — Ruanftrix
// 负责创建窗口、文件/文件夹对话框、媒体目录扫描、自定义标题栏窗口控制
const { app, BrowserWindow, Menu, dialog, ipcMain, nativeImage, screen, powerSaveBlocker, Tray, shell, globalShortcut } = require('electron')
const path = require('path')
const fs = require('fs')
const { spawn, execFile } = require('child_process')
// 歌词恢复工具需要按原文件编码回写（GBK/GB18030 无法用 Buffer 直接编码）
const iconv = require('iconv-lite')

// GitHub / CDN 这类外部 HTTPS 站点在部分机器上会走系统根证书；
// Electron 默认可能优先使用内置 CA bundle，导致校验失败。强制启用系统证书库后，
// axios / fetch / https 请求会按系统信任链进行校验，避免“unable to verify the first certificate”。
app.commandLine.appendSwitch('use-system-ca')

const UPDATE_INSTALL_ARG = '--install-update'
const UPDATE_INSTALL_PATH = process.argv.includes(UPDATE_INSTALL_ARG)
    ? process.argv[process.argv.indexOf(UPDATE_INSTALL_ARG) + 1]
    : null
if (UPDATE_INSTALL_PATH && fs.existsSync(UPDATE_INSTALL_PATH)) {
  try {
    const installer = spawn(UPDATE_INSTALL_PATH, [], { detached: true, stdio: 'ignore' })
    installer.unref()
    isQuitting = true
    app.exit(0)
  } catch (e) {
    console.error('[update-install] spawn failed:', e)
    isQuitting = true
    app.exit(1)
  }
}

// 支持的媒体扩展名分类
const MEDIA_EXT = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'jpg2', 'j2k', 'jpf', 'ico', 'jfif'],
  video: ['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'mpg', 'mpeg', '3gp', '3g2', 'ts', 'm2ts'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'wma', 'weba', 'amr', 'mid', 'midi']
}
const ALL_EXT = [...MEDIA_EXT.image, ...MEDIA_EXT.video, ...MEDIA_EXT.audio]

let win = null
// dev 模式：`electron . --dev` 时打开 DevTools 便于排查
const IS_DEV = process.argv.includes('--dev')

// 平台判定：跨平台适配用。
// 「强制对齐 DLC」与「设为默认打开方式」仅 Windows 可用（依赖 Windows 专用引擎 / assoc-helper.exe），
// 其他平台隐藏入口并由 IPC 守卫兜底。
const IS_WIN = process.platform === 'win32'
const IS_X86 = process.arch === 'ia32'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'

// 从启动参数中提取媒体文件（作为默认打开方式被调用时，系统会把文件路径传进来）
function mediaFromArgv(argv) {
  return (argv || []).filter(a => typeof a === 'string')
    .filter(a => !a.startsWith('-'))
    .filter(a => fs.existsSync(a) && isMedia(a))
    .map(p => ({ path: p, name: path.basename(p), type: classify(p) }))
}

// 单实例锁：再次用「打开方式」启动时把媒体转发给已运行的实例
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_evt, argv) => {
    const files = mediaFromArgv(argv)
    showMainWin()   // 哪怕是隐藏到托盘，也唤回主窗口
    if (win && !win.isDestroyed() && files.length) win.webContents.send('open-files-launch', files)
  })
}

function isMedia(file) {
  const ext = path.extname(file).slice(1).toLowerCase()
  return MEDIA_EXT.image.includes(ext) || MEDIA_EXT.video.includes(ext) || MEDIA_EXT.audio.includes(ext)
}

// macOS：Finder「打开方式 / 拖到应用图标」通过 open-file 事件派发，不走命令行参数（argv）。
// 窗口/渲染层未就绪时先入队，待主窗口加载完成后补发，避免早期事件丢失。
const pendingOpenFiles = []
function deliverOpenFiles(files) {
  if (!files || !files.length) return
  if (win && !win.isDestroyed() && win.webContents) {
    const send = () => win.webContents.send('open-files-launch', files)
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send)
    else send()
  } else {
    pendingOpenFiles.push(...files)
  }
}
app.on('open-file', (e, filePath) => {
  e.preventDefault()
  if (!isMedia(filePath)) return
  const item = { path: filePath, name: path.basename(filePath), type: classify(filePath) }
  if (!app.isReady()) { pendingOpenFiles.push(item); return }   // 就绪前触发，先入队
  showMainWin()                                                 // 哪怕是隐藏到托盘，也唤回主窗口
  deliverOpenFiles([item])
})

function classify(file) {
  const ext = path.extname(file).slice(1).toLowerCase()
  if (MEDIA_EXT.image.includes(ext)) return 'image'
  if (MEDIA_EXT.video.includes(ext)) return 'video'
  return 'audio'
}

/* ============================================================
   桌面歌词窗口：置顶、透明、无边、可拖动、不占任务栏
   ============================================================ */
let lyricsWin = null
let desktopLyricsOn = false
let lastLyricsText = ''
const lyricsStylePath = () => path.join(app.getPath('userData'), 'desktop-lyrics.json')
function loadLyricsStyle() {
  try {
    if (fs.existsSync(lyricsStylePath())) return JSON.parse(fs.readFileSync(lyricsStylePath(), 'utf8'))
  } catch (e) {}
  return { size: 30, color: '#ffffff', width: 920 }
}
function saveLyricsStyle(s) {
  try { fs.writeFileSync(lyricsStylePath(), JSON.stringify(s || {}), 'utf8') } catch (e) {}
}
// 按歌词字符数估算一条歌词所需的窗口宽度（智能模式）：中文约 1 字宽，ASCII 折半 + 内边距
function applyLyricsWidth(w) {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const b = lyricsWin.getBounds()
  // resizable:false 在 Windows 会连程序内的 setSize 一并禁用，需临时放开再收回
  lyricsWin.setResizable(true)
  lyricsWin.setSize(Math.max(160, Math.min(1800, w | 0)) || 160, b.height)
  lyricsWin.setResizable(false)
}
function pushLyricsStyle(s) {
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.webContents.send('lyrics:style', s)
}
function ensureLyricsWin() {
  if (lyricsWin && !lyricsWin.isDestroyed()) return lyricsWin
  const cw = (loadLyricsStyle().width) || 920
  lyricsWin = new BrowserWindow({
    width: cw, height: LYRICS_BASE_HEIGHT,
    frame: false, transparent: true, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
    fullscreenable: false,
    // 初始不可聚焦：应用启动预热时不会抢走任何前台程序的焦点。
    // 实际交互态由 applyLyricsIgnoreMouse 按前台进程动态管理：
    // 普通桌面场景设为可聚焦（但不主动 focus，showInactive 不抢焦点），
    // 命中 QEMU / 虚拟机 / 远程桌面等独占输入程序时切回不可聚焦 + 鼠标穿透。
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false
    }
  })
  lyricsWin.setFocusable(false)
  lyricsWin.setAlwaysOnTop(true, 'screen-saver')
  // 默认就是普通可交互窗口：hover、光标形状、拖拽全部由 Chromium 原生处理，
  // 没有任何坐标轮询参与判定，因此不会出现“悬停一闪就消失”这类抖动。
  // 只有前台命中独占输入程序（QEMU / 虚拟机 / 远程桌面）时才整窗穿透。
  lyricsWin.setIgnoreMouseEvents(false)
  lyricsWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // 默认停靠在主屏工作区底部中央
  const wa = screen.getPrimaryDisplay().workArea
  lyricsWin.setPosition(wa.x + Math.round((wa.width - cw) / 2), wa.y + wa.height - 170)
  lyricsWin.loadFile(path.join(__dirname, 'app', 'lyrics.html'))
  // 调试开关：`electron . --lyrics-debug` 启动时自动为歌词窗口打开独立 DevTools。
  // 输入护栏的所有状态日志都带 [lyrics-guard] 前缀，可直接在控制台里过滤。
  if (process.argv.includes('--lyrics-debug')) {
    lyricsWin.webContents.openDevTools({ mode: 'detach' })
  }
  lyricsWin.on('closed', () => {
    lyricsWin = null
    lyricsIgnoreMouse = null
    stopLyricsInputGuards()
  })
  // 窗口显隐驱动「输入护栏」的启停：隐藏时不必每 100ms 采样光标，也无需占用热键
  lyricsWin.on('show', () => { startLyricsInputGuards() })
  lyricsWin.on('hide', () => { stopLyricsInputGuards() })
  // 置顶保持：部分程序（安装器、录屏工具、游戏启动器）会把自己置顶到我们之上，
  // 低频重设可把歌词栏抢回最高层级（screen-saver 是 Electron 内置最高层）
  startLyricsTopmostKeeper()
  // 捕获歌词窗口的脚本报错/控制台消息，转发到主进程终端与主窗口 DevTools，便于在歌词栏内排查
  lyricsWin.webContents.on('console-message', (evt, levelOrDetails, maybeMsg, line, source) => {
    let level = typeof levelOrDetails === 'number' ? levelOrDetails : (levelOrDetails && levelOrDetails.level)
    let msg = typeof maybeMsg === 'string' ? maybeMsg : (levelOrDetails && levelOrDetails.message)
    console.log(`[lyrics-window] ${msg}`)
    if (win && !win.isDestroyed()) {
      const sev = (level === 2 || level === 'warning') ? 'warn' : (level >= 3 ? 'error' : 'log')
      try {
        win.webContents.executeJavaScript(
          `console.${sev}('[lyrics-window] ' + ${JSON.stringify(String(msg))})`).catch(() => {})
      } catch (e) {}
    }
  })
  lyricsWin.webContents.on('render-process-gone', (_e, details) => {
    console.log(`[lyrics-window] render process gone: ${details && details.reason}`)
  })
  // 页面就绪后再补发样式与当前歌词（此前发送会因 webContents 未就绪而丢失）
  lyricsWin.webContents.on('did-finish-load', () => {
    lyricsWin.webContents.send('lyrics:style', loadLyricsStyle())
    lyricsWin.webContents.send('lyrics:playstate', lastPlayingState)
    if (lastLyricsText) lyricsWin.webContents.send('lyrics:set', lastLyricsText)
    // 输入状态：当前前台是否是需要独占鼠标的软件、救命热键是否注册成功
    lyricsWin.webContents.send('lyrics:capture', { app: lyricsCaptureApp, hotkeyOk: lyricsHotkeyOk })
    lyricsWin.webContents.send('lyrics:rescue-result', { type: 'hotkey', ok: lyricsHotkeyOk, accel: lyricsHotkeyActive })
  })
  return lyricsWin
}
function setDesktopLyricsOn(on) {
  desktopLyricsOn = !!on
  if (!desktopLyricsOn && lyricsWin && !lyricsWin.isDestroyed() && lyricsWin.isVisible()) lyricsWin.hide()
  // 同步到主窗口，让设置开关回显（例如歌词窗口自身被关闭）
  if (win && !win.isDestroyed()) win.webContents.send('lyrics:state', desktopLyricsOn)
}
ipcMain.handle('lyrics:show', (_e, text) => {
  const t = (text == null) ? '' : text
  lastLyricsText = t
  // 延迟到页面就绪后设置，避免丢失
  if (t !== '') {
    const w = ensureLyricsWin()
    if (w.webContents.isLoading()) {
      w.webContents.once('did-finish-load', () => w.webContents.send('lyrics:set', t))
    } else {
      w.webContents.send('lyrics:set', t)
    }
    if (!w.isVisible()) w.showInactive()
  } else {
    if (lyricsWin && !lyricsWin.isDestroyed() && lyricsWin.isVisible()) lyricsWin.hide()
  }
})
// 桌面歌词逐字填充进度（渲染进程每帧推送，仅在窗口存在时转发）
ipcMain.on('lyrics:fill', (_e, s) => {
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.webContents.send('lyrics:fill', s)
})
ipcMain.on('lyrics-ui-close', () => setDesktopLyricsOn(false))
// 桌面歌词悬停控制条 → 转发给主窗口执行播放控制
ipcMain.on('lyrics:control', (_e, act) => {
  if (win && !win.isDestroyed()) win.webContents.send('lyrics-ctl', act)
})
// 主窗口播放状态 → 转发给歌词小窗，用于切换播放/暂停图标
let lastPlayingState = false
ipcMain.on('lyrics:playstate', (_e, playing) => {
  lastPlayingState = !!playing
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.webContents.send('lyrics:playstate', lastPlayingState)
})
ipcMain.on('lyrics-ui-style', (_e, patch) => {
  const s = Object.assign(loadLyricsStyle(), patch || {})
  saveLyricsStyle(s)
  pushLyricsStyle(s)
})
ipcMain.on('lyrics-ui-width', (_e, w) => {
  // 手动调宽
  const s = Object.assign(loadLyricsStyle(), { width: Math.max(160, Math.min(1800, (w | 0) || 920)) })
  saveLyricsStyle(s)
  applyLyricsWidth(s.width)
  pushLyricsStyle(s)
})
ipcMain.handle('lyrics:pos', () => {
  if (lyricsWin && !lyricsWin.isDestroyed()) { const b = lyricsWin.getBounds(); return { x: b.x, y: b.y } }
  return { x: 0, y: 0 }
})
ipcMain.on('lyrics:move', (_e, x, y) => {
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.setPosition(Math.round(x), Math.round(y))
})
ipcMain.on('lyrics-center', () => {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const b = lyricsWin.getBounds()
  const wa = screen.getPrimaryDisplay().workArea
  lyricsWin.setPosition(wa.x + Math.round((wa.width - b.width) / 2), b.y)
})

/* ============================================================
   歌词窗口「输入护栏」
   ------------------------------------------------------------
   目标：歌词栏常驻最高层，但绝不打断需要独占鼠标的程序（QEMU / VMware /
   VirtualBox / 远程桌面 / 串流工具），同时随时能用热键唤出两个救命按钮。

   两层保障：
   1) 窗口不可聚焦（focusable:false）：前台程序只在「前台窗口失焦」时才释放
      鼠标 grab / SetCapture，而不可聚焦窗口永远不会成为前台窗口，
      所以鼠标扫过歌词栏不会把系统指针“放出来”。
   2) 前台进程探测：命中「独占输入」名单时整窗穿透（setIgnoreMouseEvents），
      歌词栏退化为纯展示层；没命中时窗口就是普通可交互窗口，
      hover / 光标 / 拖拽全部交给 Chromium 原生处理。

   为什么不做「光标坐标轮询」：getCursorScreenPoint() 与 getBounds() 之间
   只要有几像素偏差（不可见边框、DPI 换算），判定就会在 100ms 内反复翻转，
   表现为控制条一闪就没、悬停区域错位、拖拽中断。没有这套坐标判定，
   就不会有这类抖动。
   ============================================================ */
// 救命热键：刻意选四键组合，避开截图（Win+Shift+S）、另存为（Ctrl+Shift+S）、
// 显卡录屏（Alt+F 系列）等高频占用。按顺序尝试，前一个被占用就自动降级到下一个。
const LYRICS_HOTKEY_CANDIDATES = [
  'CommandOrControl+Alt+Shift+L',
  'CommandOrControl+Alt+Shift+F10',
  'CommandOrControl+Alt+Shift+F9'
]
// 需要独占鼠标/键盘输入的进程名（小写）
const CAPTURE_APP_EXACT = new Set([
  'vmware-vmx', 'vmware', 'virtualbox', 'virtualboxvm', 'vboxheadless', 'vboxsvc',
  'mstsc', 'parsec', 'parsecd', 'anydesk', 'teamviewer', 'teamviewer_service',
  'sunshine', 'rustdesk', 'wfreerdp', 'xfreerdp', 'remmina',
  'dosbox', 'dosbox-x', 'bochs', 'pcem', '86box', 'wine', 'wine64', 'proton'
])
// QEMU 各架构的可执行名统一以 qemu-system- 开头，用前缀匹配覆盖
const CAPTURE_APP_PREFIX = ['qemu-system-', 'qemu-kvm', 'qemu-']
// 救命面板展开后的窗口高度（两个按钮横排 + 提示行）
const RESCUE_PANEL_HEIGHT = 132
// 窗口宽度不足 430px 时按钮改竖排，面板需要更高
const RESCUE_PANEL_HEIGHT_NARROW = 212

let lyricsTopmostTimer = null
let lyricsForegroundProbe = null
let lyricsProbeBuf = ''
let lyricsCaptureApp = ''         // 当前前台命中「独占输入」名单的进程名，空 = 无
let lyricsRescueOpen = false      // 救命面板是否展开
let lyricsHotkeyOk = false        // 热键是否注册成功
let lyricsHotkeyActive = ''       // 实际生效的快捷键（候选列表里第一个注册成功的）
let lyricsBoundsBeforeRescue = null
// 打开救命面板「之前」的前台进程快照。
// 面板为了把 QEMU 的鼠标 grab 抢回来会主动夺取焦点，一旦拿了焦点，
// 再查 GetForegroundWindow() 就只会查到歌词窗口自己 —— 所以必须先记录再抢。
let lyricsRescueForeground = null
// 常驻探针维护的最新前台窗口快照：{ name, pid, path, title }
let lyricsForegroundSnapshot = null
// 探针是否已经产出过有效数据（用于日志与 UI 提示，避免把“还在编译”当成“没有目标”）
let lyricsProbeReady = false
let lyricsIgnoreMouse = null      // 上次设置的穿透状态（null = 尚未设置过）

function lyricsLog(...args) {
  // 统一前缀，便于在 DevTools / 终端里过滤：搜索 [lyrics-guard]
  // 文案一律用英文：Windows 终端默认 GBK 代码页，Node 输出 UTF-8 中文会变乱码，
  // 排查时反而看不清是哪一条状态。
  console.log('[lyrics-guard]', ...args)
}
function isCaptureProcess(name) {
  const n = String(name || '').trim().toLowerCase()
  if (!n) return false
  if (CAPTURE_APP_EXACT.has(n)) return true
  return CAPTURE_APP_PREFIX.some(pfx => n.startsWith(pfx))
}
function sendToLyrics(channel, payload) {
  if (lyricsWin && !lyricsWin.isDestroyed() && lyricsWin.webContents) {
    lyricsWin.webContents.send(channel, payload)
  }
}
// 穿透开关的唯一入口：缓存用于抑制前台探针的重复调用，
// 但 show / hide / 救命面板收起 / 窗口重建后必须 force=true 强制重设。
// 原因：切歌必然走 hide → showInactive，Windows 上 Chromium 重新显示透明置顶窗时
// 会重建/重置渲染层 HWND 的鼠标命中态；若缓存命中而跳过 setIgnoreMouseEvents(false)，
// 窗口会停留在「mousemove 转发有效、按下与拖动穿透到下层」的状态 ——
// 表现正是悬停能弹出按钮，却拖不动、按钮也点不动。
// 同步管理 focusable：普通桌面场景允许接收点击（移除 WS_EX_NOACTIVATE），
// 命中独占输入程序时恢复不可聚焦 + 穿透，继续保护 QEMU / 远程桌面的鼠标 grab。
function applyLyricsIgnoreMouse(ignore, force) {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const want = !!ignore
  if (!force && want === lyricsIgnoreMouse) return
  lyricsIgnoreMouse = want
  try {
    lyricsWin.setFocusable(!want)
    if (want) lyricsWin.setIgnoreMouseEvents(true, { forward: true })
    else lyricsWin.setIgnoreMouseEvents(false)
  } catch (e) {
    lyricsLog('applyLyricsIgnoreMouse failed:', e && e.message)
  }
  lyricsLog('ignore-mouse =>', want, force ? '(forced)' : '')
}
// 何时穿透：救命面板展开时绝不穿透（要能点按钮）；命中独占输入程序时整窗穿透。
// 其余情况一律保持普通窗口 —— hover / 光标 / 拖拽由 Chromium 原生负责，无需主进程介入。
function syncLyricsMouseMode(force) {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const ignore = lyricsRescueOpen ? false : !!lyricsCaptureApp
  applyLyricsIgnoreMouse(ignore, force)
}
// 悬停态兜底清除：窗口不可聚焦时，Chromium 偶尔收不到 pointerleave，
// 控制条与边框会卡在「悬停中」不消失。这里每 400ms 只做一件事 ——
// 光标明确离开窗口（外扩 24px 容差）时通知渲染层清一次状态。
// 刻意不做「在内才开启」的判定：那正是坐标偏差导致闪烁的老路，
// 而「明确在外才清除」最坏情况只是没清掉，绝不会误灭。
let lyricsHoverGuardTimer = null
let lyricsHoverGuardInside = true
function startLyricsHoverGuard() {
  if (lyricsHoverGuardTimer) return
  lyricsHoverGuardInside = true
  lyricsHoverGuardTimer = setInterval(() => {
    if (!lyricsWin || lyricsWin.isDestroyed() || !lyricsWin.isVisible()) return
    if (lyricsRescueOpen) return
    const b = lyricsWin.getBounds()
    const p = screen.getCursorScreenPoint()
    const pad = 24
    const outside = p.x < b.x - pad || p.x > b.x + b.width + pad ||
                    p.y < b.y - pad || p.y > b.y + b.height + pad
    if (outside && lyricsHoverGuardInside) {
      lyricsHoverGuardInside = false
      sendToLyrics('lyrics:pointer-out')
    } else if (!outside && !lyricsHoverGuardInside) {
      lyricsHoverGuardInside = true
    }
  }, 400)
}
function stopLyricsHoverGuard() {
  if (lyricsHoverGuardTimer) { clearInterval(lyricsHoverGuardTimer); lyricsHoverGuardTimer = null }
  lyricsHoverGuardInside = true
}
// 置顶保持：安装器 / 录屏 / 游戏启动器会把自己置顶到我们之上，低频重设把歌词栏抢回最高层。
// 频率刻意放到 10s：Windows 上每次 setAlwaysOnTop 都会重排 z-order，
// 高频调用会让悬停态与点击手感发飘；救命面板打开期间更要跳过（面板需要稳定焦点）。
function startLyricsTopmostKeeper() {
  if (lyricsTopmostTimer) return
  lyricsTopmostTimer = setInterval(() => {
    if (!lyricsWin || lyricsWin.isDestroyed() || !lyricsWin.isVisible()) return
    if (lyricsRescueOpen) return
    lyricsWin.setAlwaysOnTop(true, 'screen-saver')
  }, 10000)
}
function stopLyricsTopmostKeeper() {
  if (lyricsTopmostTimer) { clearInterval(lyricsTopmostTimer); lyricsTopmostTimer = null }
}
// 常驻 PowerShell 探测前台窗口：Node 侧无法直接读 Win32 的前台窗口，
// 用一条常驻脚本按 1s 输出一行「进程名 \t PID \t 路径 \t 标题」。
// 之所以做成常驻而不是按需查询：按需查询要启动一次 PowerShell（200~500ms），
// 那段空窗期会让「按热键打开救命面板」感觉没反应，用户于是再按一次 —— 反而把面板关掉。
// 之所以把整轮查询写进 C#：Get-Process / MainWindowTitle / ConvertTo-Json 都是
// PowerShell 层的重活，单轮几十毫秒；对齐这类 CPU 密集任务同时跑的时候，
// 这点开销会明显抢走歌词窗口的响应。改成纯 P/Invoke + 制表符输出后，单轮不到 1ms。
const FOREGROUND_PROBE_PS = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -Namespace SylphFg -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder text, int count);
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint flags, System.Text.StringBuilder exeName, ref uint size);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
public static string Snapshot() {
  IntPtr h = GetForegroundWindow();
  if (h == IntPtr.Zero) return "";
  uint pid = 0;
  GetWindowThreadProcessId(h, out pid);
  if (pid == 0) return "";
  System.Text.StringBuilder title = new System.Text.StringBuilder(512);
  GetWindowTextW(h, title, title.Capacity);
  string path = "";
  IntPtr hp = OpenProcess(0x1000, false, pid);
  if (hp != IntPtr.Zero) {
    System.Text.StringBuilder sb = new System.Text.StringBuilder(1024);
    uint size = (uint)sb.Capacity;
    if (QueryFullProcessImageNameW(hp, 0, sb, ref size)) path = sb.ToString();
    CloseHandle(hp);
  }
  string name = "";
  if (path.Length > 0) {
    int i = path.LastIndexOf('\\\\');
    name = i >= 0 ? path.Substring(i + 1) : path;
    if (name.EndsWith(".exe", System.StringComparison.OrdinalIgnoreCase)) name = name.Substring(0, name.Length - 4);
  }
  string t = title.ToString().Replace("\\t", " ").Replace("\\r", " ").Replace("\\n", " ");
  return name + "\\t" + pid + "\\t" + path + "\\t" + t;
}
'@
while ($true) {
  [Console]::Out.WriteLine([SylphFg.Win]::Snapshot())
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 1000
}
`
// 处理一行探针输出：新格式是制表符分隔（零解析成本），旧格式 JSON 仍兼容
function applyForegroundLine(rawLine) {
  const raw = String(rawLine || '').replace(/\r$/, '')
  if (!raw) return
  if (raw.includes('\t')) {
    const parts = raw.split('\t')
    const name = (parts[0] || '').trim()
    if (!name) {
      // 前台是桌面 / 无窗口 / 无权限读取：清空快照，按「无独占程序」处理
      lyricsForegroundSnapshot = null
      applyForegroundApp('')
      return
    }
    lyricsForegroundSnapshot = {
      name,
      pid: Number(parts[1]) || 0,
      path: String(parts[2] || ''),
      title: String(parts.slice(3).join(' ') || '')
    }
    if (!lyricsProbeReady) {
      lyricsProbeReady = true
      lyricsLog('foreground probe ready, current =', name, lyricsForegroundSnapshot.pid)
    }
    applyForegroundApp(name)
    return
  }
  const text = raw.trim()
  let obj = null
  if (text && text !== '{}') {
    try { obj = JSON.parse(text) } catch (e) { obj = null }
  }
  if (obj && obj.name) {
    lyricsForegroundSnapshot = {
      name: String(obj.name),
      pid: Number(obj.pid) || 0,
      path: String(obj.path || ''),
      title: String(obj.title || '')
    }
    if (!lyricsProbeReady) {
      lyricsProbeReady = true
      lyricsLog('foreground probe ready, current =', lyricsForegroundSnapshot.name, lyricsForegroundSnapshot.pid)
    }
    applyForegroundApp(lyricsForegroundSnapshot.name)
    return
  }
  // 解析不出 JSON：可能是旧格式的裸进程名，或前台是空（桌面/无窗口）
  lyricsForegroundSnapshot = null
  applyForegroundApp(text)
}
function applyForegroundApp(rawName) {
  const name = String(rawName || '').trim()
  // 自己不算；其余按名单判定
  const hit = (name && name.toLowerCase() !== 'sylphplay' && isCaptureProcess(name)) ? name : ''
  if (hit === lyricsCaptureApp) return
  lyricsCaptureApp = hit
  lyricsLog('foreground =>', name || '(empty)', hit ? ('capture app, passthrough: ' + hit) : 'normal, interactive')
  syncLyricsMouseMode()
  sendToLyrics('lyrics:capture', { app: lyricsCaptureApp, hotkeyOk: lyricsHotkeyOk })
}
function startLyricsForegroundProbe() {
  if (!IS_WIN || lyricsForegroundProbe) return
  lyricsProbeReady = false
  try {
    lyricsForegroundProbe = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FOREGROUND_PROBE_PS],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    lyricsForegroundProbe.stdout.setEncoding('utf8')
    lyricsForegroundProbe.stdout.on('data', (chunk) => {
      lyricsProbeBuf += chunk
      let nl = lyricsProbeBuf.indexOf('\n')
      while (nl >= 0) {
        applyForegroundLine(lyricsProbeBuf.slice(0, nl))
        lyricsProbeBuf = lyricsProbeBuf.slice(nl + 1)
        nl = lyricsProbeBuf.indexOf('\n')
      }
      // 防御：脚本若输出异常长的一行（超长路径等），丢弃缓冲避免内存增长
      if (lyricsProbeBuf.length > 16384) lyricsProbeBuf = ''
    })
    lyricsForegroundProbe.on('exit', () => { lyricsForegroundProbe = null; lyricsProbeBuf = ''; lyricsProbeReady = false })
    lyricsForegroundProbe.on('error', () => { lyricsForegroundProbe = null; lyricsProbeReady = false })
    // Add-Type 首次编译 C# 在部分机器上要 10 秒左右，这里如实提示，避免误以为探针挂了
    lyricsLog('foreground probe starting (first run compiles C#, may take ~10s)')
  } catch (e) {
    lyricsForegroundProbe = null
    lyricsProbeReady = false
    lyricsLog('foreground probe failed to start:', e && e.message)
  }
}
function stopLyricsForegroundProbe() {
  if (lyricsForegroundProbe) {
    try { lyricsForegroundProbe.kill() } catch (e) {}
    lyricsForegroundProbe = null
  }
  lyricsProbeBuf = ''
  lyricsForegroundSnapshot = null
  lyricsProbeReady = false
  if (lyricsCaptureApp) {
    lyricsCaptureApp = ''
    sendToLyrics('lyrics:capture', { app: '', hotkeyOk: lyricsHotkeyOk })
    syncLyricsMouseMode()
  }
}
// 救命热键：歌词窗口不可聚焦 → 收不到键盘事件，键盘指令只能由主进程全局注册
function registerLyricsHotkey() {
  if (lyricsHotkeyOk) return
  for (const accel of LYRICS_HOTKEY_CANDIDATES) {
    try {
      if (globalShortcut.register(accel, () => { toggleLyricsRescue() })) {
        lyricsHotkeyOk = true
        lyricsHotkeyActive = accel
        lyricsLog('rescue hotkey registered:', accel)
        break
      }
    } catch (e) {
      lyricsLog('rescue hotkey register error:', accel, e && e.message)
    }
  }
  if (!lyricsHotkeyOk) {
    console.warn('[lyrics-guard] all rescue hotkey candidates are taken; use the first-aid button in the lyrics bar')
  }
  sendToLyrics('lyrics:rescue-result', { type: 'hotkey', ok: lyricsHotkeyOk, accel: lyricsHotkeyActive })
}
function unregisterLyricsHotkey() {
  if (!lyricsHotkeyOk) return
  try { globalShortcut.unregister(lyricsHotkeyActive) } catch (e) {}
  lyricsHotkeyOk = false
  lyricsHotkeyActive = ''
}
// resizable:false 在 Windows 会连程序内的 setBounds 一并限制，需临时放开再收回
function setLyricsBoundsLoose(b) {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  lyricsWin.setResizable(true)
  lyricsWin.setBounds(b)
  lyricsWin.setResizable(false)
}
// 歌词栏的标准高度（与 BrowserWindow 创建时的 height 一致）。
// 收起面板时直接用这个值兜底，不依赖快照是否还在 —— 否则一旦快照被清空，
// 窗口就会永远停在面板高度上，看起来像「面板关不掉」。
const LYRICS_BASE_HEIGHT = 92
function restoreLyricsWindowSize() {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const cur = lyricsWin.getBounds()
  const keep = lyricsBoundsBeforeRescue
  const bottom = keep ? (keep.y + keep.height) : (cur.y + cur.height)
  setLyricsBoundsLoose({
    x: keep ? keep.x : cur.x,
    y: Math.max(0, bottom - LYRICS_BASE_HEIGHT),
    width: keep ? keep.width : cur.width,
    height: LYRICS_BASE_HEIGHT
  })
  lyricsBoundsBeforeRescue = null
  lyricsLog('lyrics bounds restored =>', JSON.stringify(lyricsWin.getBounds()))
}
// 展开 / 收起救命面板
function toggleLyricsRescue(force) {
  if (!lyricsWin || lyricsWin.isDestroyed()) return
  const want = (typeof force === 'boolean') ? force : !lyricsRescueOpen
  if (want === lyricsRescueOpen) return
  if (want) {
    lyricsRescueOpen = true
    // 目标取自常驻探针的最新快照（≤900ms 前的真实前台窗口）。
    // 不能用现查：查一次要起 PowerShell，几百毫秒的空窗会让用户以为没反应而再按一次。
    // 也不能在抢焦点之后查：那时前台已经变成歌词窗口自己了。
    lyricsRescueForeground = lyricsForegroundSnapshot ? { ...lyricsForegroundSnapshot } : null
    lyricsLog('rescue panel open, target =', lyricsRescueForeground
      ? (lyricsRescueForeground.name + ' / pid ' + lyricsRescueForeground.pid)
      : (lyricsProbeReady ? '(no foreground window)' : '(probe not ready yet)'))
    const b = lyricsWin.getBounds()
    lyricsBoundsBeforeRescue = { ...b }
    // 窗口被拖得很窄时按钮会改成竖排，需要更高的面板，否则副标题会被裁掉
    const panelH = b.width < 430 ? RESCUE_PANEL_HEIGHT_NARROW : RESCUE_PANEL_HEIGHT
    // 底边固定、向上长高，保证面板完整可见且不改变用户摆放的位置基准
    setLyricsBoundsLoose({
      x: b.x,
      y: Math.max(0, b.y + b.height - panelH),
      width: b.width,
      height: panelH
    })
    // 关键一步：QEMU 这类程序在「失焦」时才会释放鼠标 grab。
    // 面板要能点，就必须主动夺取焦点把系统指针放出来 —— 这正是救命链路所需的。
    lyricsWin.setFocusable(true)
    lyricsWin.setIgnoreMouseEvents(false)
    lyricsIgnoreMouse = false
    if (!lyricsWin.isVisible()) lyricsWin.show()
    lyricsWin.focus()
    sendToLyrics('lyrics:rescue', true)
  } else {
    lyricsRescueOpen = false
    sendToLyrics('lyrics:rescue', false)
    // 恢复纯展示：窗口尺寸还原后强制重设穿透与可聚焦态，避免缓存与实际 HWND 脱节
    lyricsWin.setFocusable(false)
    restoreLyricsWindowSize()
    syncLyricsMouseMode(true)
  }
}
let lyricsShowSyncTimer = null
function startLyricsInputGuards() {
  startLyricsTopmostKeeper()
  startLyricsHoverGuard()
  // 探针由应用启动时预热并常驻，这里只做幂等兜底（已启动会直接返回）
  startLyricsForegroundProbe()
  registerLyricsHotkey()
  // 每次 show 都强制重设穿透与可聚焦态，不能依赖缓存：
  // 切歌的 hide → showInactive 循环会让 Windows 上重建的渲染层 HWND 丢失点击能力。
  syncLyricsMouseMode(true)
  // Chromium 在 show 之后可能异步重建 RenderWidgetHostHWND，补一次强制同步兜底
  if (lyricsShowSyncTimer) clearTimeout(lyricsShowSyncTimer)
  lyricsShowSyncTimer = setTimeout(() => {
    lyricsShowSyncTimer = null
    if (lyricsWin && !lyricsWin.isDestroyed() && lyricsWin.isVisible()) syncLyricsMouseMode(true)
  }, 150)
  lyricsLog('guards started (interactive mode)')
}
function stopLyricsInputGuards() {
  if (lyricsShowSyncTimer) { clearTimeout(lyricsShowSyncTimer); lyricsShowSyncTimer = null }
  stopLyricsTopmostKeeper()
  stopLyricsHoverGuard()
  unregisterLyricsHotkey()
  // 面板还开着就完整收起（窗口尺寸一并还原），避免下次显示时停在半开状态
  if (lyricsRescueOpen) {
    toggleLyricsRescue(false)
  } else {
    lyricsBoundsBeforeRescue = null
  }
  lyricsRescueForeground = null
  lyricsLog('guards stopped')
}
// 唤回主窗口（救命按钮 2）
function focusMainWindowFromLyrics() {
  setMacDockVisible(true)
  if (!win || win.isDestroyed()) { createWindow(); return }
  if (win.isMinimized()) win.restore()
  win.setSkipTaskbar(false)
  win.show()
  win.focus()
}
// 打开并置顶任务管理器（救命按钮 1）
// 任务管理器由 explorer 之外的方式启动时可能带 UIPI 保护，SetWindowPos 失败会如实回报，
// 由歌词窗口提示用户手动置顶，不静默吞掉失败。
const TASKMGR_TOPMOST_PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace SylphTm -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@
Start-Process -FilePath 'taskmgr.exe'
$hwnd = [IntPtr]::Zero
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 200
  $procs = Get-Process -Name 'Taskmgr' -ErrorAction SilentlyContinue
  foreach ($p in $procs) {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero) { $hwnd = $p.MainWindowHandle; break }
  }
  if ($hwnd -ne [IntPtr]::Zero) { break }
}
if ($hwnd -eq [IntPtr]::Zero) { [Console]::Out.WriteLine('fail:no-window'); exit 0 }
[void][SylphTm.Win]::ShowWindow($hwnd, 9)
$ok = [SylphTm.Win]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0003)
if ($ok) { [Console]::Out.WriteLine('ok') } else { [Console]::Out.WriteLine('fail:topmost') }
`
function openTopmostTaskManager() {
  return new Promise((resolve) => {
    if (!IS_WIN) { resolve({ ok: false, reason: 'platform' }); return }
    let child
    try {
      child = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', TASKMGR_TOPMOST_PS],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (e) {
      resolve({ ok: false, reason: 'spawn' })
      return
    }
    let out = ''
    let settled = false
    const finish = (r) => { if (!settled) { settled = true; resolve(r) } }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { out += c })
    child.on('error', () => finish({ ok: false, reason: 'spawn' }))
    child.on('exit', () => finish({ ok: out.includes('ok'), reason: out.trim() }))
    // 兜底：20s 内没有结论就强制结束，避免挂起的 PowerShell 残留
    setTimeout(() => { try { child.kill() } catch (e) {} finish({ ok: false, reason: 'timeout' }) }, 20000)
  })
}
ipcMain.on('lyrics:rescue-action', async (_e, act) => {
  if (act === 'taskmgr') {
    const r = await openTopmostTaskManager()
    sendToLyrics('lyrics:rescue-result', { type: 'taskmgr', ok: !!r.ok, reason: r.reason || '' })
    toggleLyricsRescue(false)
  } else if (act === 'main') {
    focusMainWindowFromLyrics()
    sendToLyrics('lyrics:rescue-result', { type: 'main', ok: true, reason: '' })
    toggleLyricsRescue(false)
  }
})
ipcMain.on('lyrics:rescue-close', () => { toggleLyricsRescue(false) })
// 工具栏上的急救按钮：不依赖全局热键，热键被占用时仍能打开救命面板
ipcMain.on('lyrics:rescue-toggle', () => { toggleLyricsRescue() })

/* ------------------------------------------------------------
   救命面板：强制结束前台窗口
   ------------------------------------------------------------
   用于「某个置顶软件失控、盖住一切、连任务管理器都调不出来」的场景。
   结束策略逐级升级，失败如实回报：
     1) taskkill /F /T       —— 普通权限
     2) 提权 taskkill（UAC）  —— 目标以管理员身份运行时才需要
     3) 提权 wmic terminate   —— 少数进程只认这一种
   刻意不做内核 / PPL 级绕过：那属于驱动对抗，会触发安全软件拦截，
   也会让系统进入不稳定状态，不属于「救命」该做的事。
   系统关键进程与自身进程一律拒绝，避免一键送走桌面。
   ------------------------------------------------------------ */
const KILL_DENY = new Set([
  'system', 'idle', 'registry', 'smss', 'csrss', 'wininit', 'services', 'lsass',
  'winlogon', 'dwm', 'fontdrvhost', 'svchost', 'taskhostw', 'sihost', 'userinit',
  'explorer', 'sylphplay', 'electron'
])
// 查询当前前台窗口所属进程（含路径，便于用户确认目标）
function runCmd(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs || 20000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        out: String(stdout || '') + String(stderr || ''),
        err: err ? String(err.message || '') : ''
      })
    })
  })
}
// 目标是否还活着（顺带校验进程名，防止 PID 复用后误杀别的程序）
function isPidAlive(pid, name) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err) { resolve(false); return }
      const out = String(stdout || '').trim()
      // 无匹配时中文系统会输出「信息: 没有运行的任务…」，有效行一律以双引号开头
      if (!out.startsWith('"')) { resolve(false); return }
      const expect = String(name || '').toLowerCase() + '.exe'
      resolve(out.toLowerCase().includes(expect))
    })
  })
}
// 提权执行 taskkill：返回 { canceled } 或 { ok }
async function killElevated(pid) {
  const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $p = Start-Process -FilePath 'taskkill.exe' -ArgumentList '/F','/T','/PID','${pid}' -Verb RunAs -Wait -PassThru
  Write-Output ('EXIT:' + $p.ExitCode)
} catch {
  Write-Output 'CANCELED'
}
`
  const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 60000)
  if (/CANCELED/.test(r.out)) return { canceled: true }
  return { ok: /EXIT:0/.test(r.out) }
}
// 提权执行 wmic terminate（个别进程只认这个通道）
async function killByWmic(pid) {
  const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $p = Start-Process -FilePath 'wmic.exe' -ArgumentList 'process','where','processid=${pid}','call','terminate' -Verb RunAs -Wait -PassThru
  Write-Output ('EXIT:' + $p.ExitCode)
} catch {
  Write-Output 'CANCELED'
}
`
  const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 60000)
  if (/CANCELED/.test(r.out)) return { canceled: true }
  return { ok: /EXIT:0/.test(r.out) }
}
async function killProcessHard(pid, name) {
  // 1) 普通权限
  let r = await runCmd('taskkill', ['/F', '/T', '/PID', String(pid)])
  if (r.ok) return { ok: true, method: 'taskkill' }
  // 2) 提权（UAC）：目标以管理员身份运行时会走到这里
  let e = await killElevated(pid)
  if (e.canceled) return { ok: false, reason: 'uac-canceled' }
  if (e.ok) return { ok: true, method: 'elevated' }
  // 3) wmic 兜底
  e = await killByWmic(pid)
  if (e.canceled) return { ok: false, reason: 'uac-canceled' }
  if (e.ok) return { ok: true, method: 'wmic' }
  // 4) 复查：某些进程报错但其实已经死了
  const alive = await isPidAlive(pid, name)
  if (!alive) return { ok: true, method: 'gone' }
  return { ok: false, reason: 'protected' }
}
ipcMain.handle('lyrics:foreground-info', async () => {
  // 只认「打开面板那一刻」记录的探针快照。
  // 面板已经抢走焦点，任何实时查询都只会查到歌词窗口自己，等于自欺欺人。
  const info = lyricsRescueForeground
  if (!info) return { ok: false, reason: 'no-snapshot', probeReady: lyricsProbeReady }
  const nm = String(info.name || '').toLowerCase()
  const denied = KILL_DENY.has(nm) || Number(info.pid) === process.pid
  lyricsLog('foreground-info =>', info.name, info.pid, denied ? '(protected)' : '')
  return {
    ok: true,
    name: info.name,
    pid: info.pid,
    path: info.path || '',
    title: info.title || '',
    denied,
    denyReason: denied ? '系统关键进程或本程序自身，已拒绝结束' : ''
  }
})
ipcMain.handle('lyrics:kill-foreground', async (_e, payload) => {
  const pid = Number(payload && payload.pid)
  const name = String((payload && payload.name) || '')
  if (!pid || !name) return { ok: false, reason: 'bad-target' }
  if (KILL_DENY.has(name.toLowerCase()) || pid === process.pid) return { ok: false, reason: 'denied' }
  // 执行前复查：前后台切换可能已让 PID 指向别的进程
  const alive = await isPidAlive(pid, name)
  if (!alive) return { ok: false, reason: 'gone' }
  const res = await killProcessHard(pid, name)
  lyricsLog('kill result:', name, pid, JSON.stringify(res))
  return res
})

// 递归扫描目录收集媒体文件
function scanFolder(dir, recursive = true) {
  const out = []
  function walk(p, depthFirst = true) {
    let items = []
    try { items = fs.readdirSync(p, { withFileTypes: true }) } catch (e) { return }
    for (const it of items) {
      const full = path.join(p, it.name)
      if (it.isDirectory()) {
        if (recursive) walk(full)
      } else if (it.isFile() && isMedia(it.name)) {
        out.push({ path: full, name: it.name, type: classify(full) })
      }
    }
  }
  walk(dir)
  return out
}

/* ============================================================
   窗口尺寸/位置记忆：存于用户数据目录 window-state.json，下次启动恢复
   ============================================================ */
const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json')
function loadWindowState() {
  try {
    const d = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'))
    if (!d || !d.width || !d.height) return null
    // 确保窗口至少部分落在某个屏幕上
    const bounds = { x: Number.isFinite(d.x) ? d.x : 0, y: Number.isFinite(d.y) ? d.y : 0, width: d.width, height: d.height }
    let visible = false
    for (const disp of screen.getAllDisplays()) {
      const a = disp.workArea
      if (bounds.x < a.x + a.width && bounds.x + bounds.width > a.x &&
          bounds.y < a.y + a.height && bounds.y + bounds.height > a.y) { visible = true; break }
    }
    if (!visible) return null
    return bounds
  } catch (e) { return null }
}
function saveWindowState() {
  if (!win || win.isDestroyed()) return
  const b = win.getBounds()
  try {
    fs.writeFileSync(windowStateFile(), JSON.stringify({
      x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized()
    }), 'utf8')
  } catch (e) { /* 忽略写失败 */ }
}

/* ============================================================
   后台播放：关闭到托盘
   ============================================================ */
let tray = null
let isQuitting = false   // 处于显式退出流程时不再拦截关闭

// 「关闭时后台播放（到托盘）」开关：true=关闭最小化到托盘；false=关闭即完全退出
let trayOnClose = true
// closeAsk=true 时每次关闭都弹窗询问；用户在弹窗勾选「记住」或在设置里改过开关后置 false
let closeAsk = true
function trayOnClosePath() { return path.join(app.getPath('userData'), 'tray-on-close.json') }
function loadTrayOnClose() {
  try {
    const j = JSON.parse(fs.readFileSync(trayOnClosePath(), 'utf8'))
    closeAsk = j.ask !== false
    return j.on !== false
  } catch (e) { closeAsk = true; return true }
}
function saveCloseCfg() {
  try { fs.writeFileSync(trayOnClosePath(), JSON.stringify({ on: trayOnClose, ask: closeAsk })) } catch (e) {}
}
ipcMain.handle('set-tray-on-close', (_e, on) => {
  trayOnClose = !!on
  closeAsk = false   // 设置里手动改过 → 不再弹窗询问
  saveCloseCfg()
  return trayOnClose
})
// 关闭时弹窗询问：直接退出 or 最小化到托盘（可勾选记住）
// 不走 dialog.showMessageBox（那是原生 Tauri 风格），改用 WebView 内自定义弹窗
ipcMain.on('close-choice', (_e, payload) => {
  if (!payload || !payload.action) return
  trayOnClose = payload.action === 'tray'
  if (payload.remember) { closeAsk = false; saveCloseCfg() }
  if (win && !win.isDestroyed()) win.webContents.send('tray-on-close-state', { on: trayOnClose, ask: closeAsk })
  if (trayOnClose) {
    win.hide()
    setMacDockVisible(false)
    if (tray) tray.setToolTip && tray.setToolTip('Sylphplay · 已最小化到托盘，音乐仍在播放')
  } else {
    quitApp()
  }
})
function askCloseAction() {
  if (win && !win.isDestroyed()) win.webContents.send('ask-close')
}
// 系统深浅变化由渲染进程的 prefers-color-scheme 监听处理
// 视频窗口置顶开关
ipcMain.on('set-always-on-top', (_e, on) => {
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(!!on)
})
// 后台节流开关：true=允许节流(默认)，false=禁止节流(后台永远刷新)
ipcMain.on('set-background-throttle', (_e, allowed) => {
  if (win && !win.isDestroyed() && win.webContents) win.webContents.setBackgroundThrottling(!!allowed)
})

// macOS：切换到非激活态（隐藏 Dock 图标）或常规态（显示 Dock 图标）。
// 关闭窗口隐藏到菜单栏时隐藏 Dock，唤回主窗口时还原，符合 mac 后台常驻类应用习惯。
function setMacDockVisible(visible) {
  if (!IS_MAC || !app.dock) return
  try { visible ? app.dock.show() : app.dock.hide() } catch (e) {}
}

function showMainWin() {
  setMacDockVisible(true)   // macOS：唤回窗口时还原 Dock 图标
  if (!win || win.isDestroyed()) { createWindow(); return }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}
function quitApp() {
  if (isQuitting) return
  isQuitting = true
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.close()
  if (win && !win.isDestroyed()) win.close()
  app.quit()
}
function createTray() {
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.png')
    let icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty()
    if (icon.isEmpty()) icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')
    // 平台差异化尺寸：macOS 菜单栏 16pt；Linux 各 DE 托盘 22px 更清晰；Windows 16px
    const traySize = IS_MAC ? 16 : (IS_LINUX ? 22 : 16)
    const trayIcon = icon.resize({ width: traySize, height: traySize })
    // macOS：标记为 template image，由系统按菜单栏深浅自动反色，避免图标看不见
    if (IS_MAC) { try { trayIcon.setTemplateImage(true) } catch (e) {} }
    tray = new Tray(trayIcon)
    tray.setToolTip('Sylphplay · 后台播放中，点击恢复')
    const menu = Menu.buildFromTemplate([
      { label: '显示主界面', click: () => showMainWin() },
      { type: 'separator' },
      { label: '退出 Sylphplay', click: () => quitApp() }
    ])
    tray.setContextMenu(menu)
    // 交互差异：Windows 单击图标恢复窗口；
    // macOS 设了菜单后单击即弹出菜单（系统惯例），不再绑定 click 恢复；
    // Linux 多数 DE（AppIndicator）下 click 事件不可靠，统一依赖右键/左键菜单。
    if (IS_WIN) {
      tray.on('click', () => showMainWin())
    } else if (IS_MAC) {
      tray.on('double-click', () => showMainWin())
    }
    console.log('[tray] created ok, platform=', process.platform)
  } catch (e) {
    console.error('[tray] create error:', e)
  }
}

function createWindow() {
  // 应用图标（窗口 + 任务栏）
  const icon = path.join(__dirname, 'assets', 'icon.png')
  const appIcon = fs.existsSync(icon) ? nativeImage.createFromPath(icon) : undefined

  const st = loadWindowState()

  win = new BrowserWindow({
    width: (st && st.width) || 1280,
    height: (st && st.height) || 800,
    x: st && st.x, y: st && st.y,
    minWidth: 820,
    minHeight: 560,
    show: false,
    // 自定义标题栏：去掉系统标题栏
    frame: false,
    backgroundColor: '#17120c',
    icon: appIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      sandbox: false,
      // 禁止后台标签页节流/休眠，保证后台播放（音频/视频）不中断
      backgroundThrottling: false
    }
  })

  win.loadFile(path.join(__dirname, 'app', 'index.html'))
  win.once('ready-to-show', () => {
    win.show()
    if (st && st.maximized) win.maximize()
    if (IS_DEV) win.webContents.openDevTools({ mode: 'detach' })
  })
  // 显式退出时才真正关闭主窗口时同步销毁桌面歌词窗口（否则它作为独立窗口会残留并阻止退出）
  win.on('closed', () => { if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.close() })
  // Windows：Win+D / 显示桌面后，Chromium 内部认为窗口状态突变需要"请求注意力"，
  // 就给任务栏发 FLASHW 红色闪烁。这是经典 Electron 毛病——正常运行中被系统隐藏
  // 不该闪，只有刚启动没获过焦点时闪才有意义。blur/hide/show 都强制清掉。
  if (IS_WIN) {
    const clearFlash = () => { try { win.flashFrame(false) } catch (_) {} }
    win.on('blur', clearFlash)
    win.on('hide', clearFlash)
    win.on('show', clearFlash)
    win.on('restore', clearFlash)
  }
  // 关闭时保存窗口状态；根据「后台播放」开关决定：隐藏到托盘继续播放，或真正退出
  win.on('close', (e) => {
    saveWindowState()
    if (isQuitting) return
    e.preventDefault()   // 先拦下，由「询问 / 记住的选择」决定后续
    if (closeAsk) { askCloseAction(); return }
    if (trayOnClose) {
      win.hide()
      setMacDockVisible(false)   // macOS：隐藏到菜单栏后一并隐藏 Dock 图标
      if (tray) tray.setToolTip && tray.setToolTip('Sylphplay · 已最小化到托盘，音乐仍在播放')
    } else {
      quitApp()
    }
  })

  // 关闭默认菜单（Windows/Linux 保持简洁）；
  // macOS 必须保留标准应用菜单，否则 Cmd+C/V/A/Q 等系统级快捷键全部失效。
  if (IS_MAC) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'windowMenu' }
    ]))
  } else {
    Menu.setApplicationMenu(null)
  }

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // 推送最大化状态变化，供渲染层切换「最大化 / 还原」图标
  win.on('maximize', () => win.webContents.send('win-maximize-change', true))
  win.on('unmaximize', () => win.webContents.send('win-maximize-change', false))
}

// ---------- 自定义标题栏窗口控制 ----------
ipcMain.handle('window-control', (_e, act) => {
  const w = BrowserWindow.getFocusedWindow() || win
  if (!w) return false
  if (act === 'minimize') w.minimize()
  else if (act === 'maximize') (w.isMaximized() ? w.unmaximize() : w.maximize())
  else if (act === 'close') w.close()
  return w.isMaximized()
})
ipcMain.handle('win-is-maximized', () => (win ? win.isMaximized() : false))

// ---------- 文件 / 文件夹对话框 ----------
function fileFilters() {
  return [
    { name: '所有媒体', extensions: ALL_EXT },
    { name: '图片', extensions: MEDIA_EXT.image },
    { name: '视频', extensions: MEDIA_EXT.video },
    { name: '音频', extensions: MEDIA_EXT.audio },
    { name: '所有文件', extensions: ['*'] }
  ]
}

ipcMain.handle('open-files', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Sylphplay — 选择要添加的媒体',
    properties: ['openFile', 'multiSelections'],
    filters: fileFilters()
  })
  if (r.canceled) return []
  return r.filePaths.map(p => ({ path: p, name: path.basename(p), type: classify(p) }))
})

ipcMain.handle('open-folder', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Sylphplay — 选择媒体文件夹',
    properties: ['openDirectory']
  })
  if (r.canceled) return []
  return scanFolder(r.filePaths[0])
})

// ---------- 歌词（LRC 等文本）----------
// 智能解码：BOM（UTF-8 / UTF-16LE / UTF-16BE）→ 严格 UTF-8 → gb18030
// 韩文、日文假名在 GB18030 里是四字节，解码器本身能覆盖；缺的是 UTF-16 这一支
function decodeText(buf) {
  try {
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(buf.subarray(2))
    }
    if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(buf.subarray(2))
    }
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(buf.subarray(3))
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch (e) {
    try { return new TextDecoder('gb18030').decode(buf) }
    catch (e2) { return buf.toString('utf8') }
  }
}
function readText(p) {
  if (!p || typeof p !== 'string') return null
  try { return decodeText(fs.readFileSync(p)) } catch (e) { return null }
}

ipcMain.handle('open-lrc', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Sylphplay — 选择歌词文件',
    properties: ['openFile'],
    filters: [
      { name: '歌词文件（LRC / 对齐 JSON）', extensions: ['lrc', 'txt', 'json'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  })
  if (r.canceled || !r.filePaths.length) return null
  const p = r.filePaths[0]
  const raw = readText(p)
  if (raw == null) return { path: p, content: null }
  // 强制对齐引擎输出的 JSON 直接当歌词用：在主进程转成逐字 LRC，渲染层无需感知格式
  if (/\.json$/i.test(p) || /^\s*\{/.test(raw)) {
    const lrc = jsonLyricsToLrc(raw)
    if (lrc == null) return { path: p, content: null, error: '这个 JSON 里没有可用的歌词行（需要 lines[].text 与 words[]）' }
    return { path: p, content: lrc }
  }
  return { path: p, content: raw }
})

// 读取歌词文件文本（供手动导入 / 自动查找同名 lrc 共用）
ipcMain.handle('read-lrc', (_e, p) => readText(p))

// 查找与媒体同名的相邻歌词（同 basename、.lrc/.txt），全平台可用；
// 另外支持强制对齐输出的同名 .json（转成逐字 LRC）
function findSidecarLrc(filePath) {
  const dir = path.dirname(filePath)
  const base = path.basename(filePath, path.extname(filePath))
  for (const ext of ['.lrc', '.txt']) {
    const cand = path.join(dir, base + ext)
    if (fs.existsSync(cand)) { try { return decodeText(fs.readFileSync(cand)) } catch (e) { } }
  }
  const jsonCand = path.join(dir, base + '.json')
  if (fs.existsSync(jsonCand)) {
    try {
      const lrc = jsonLyricsToLrc(decodeText(fs.readFileSync(jsonCand)))
      if (lrc) return lrc
    } catch (e) { }
  }
  return null
}
ipcMain.handle('find-sidecar-lrc', (_e, p) => findSidecarLrc(p))

ipcMain.handle('get-file-meta', (_e, filePath) => {
  try {
    const st = fs.statSync(filePath)
    if (st.isDirectory()) return { dir: true, path: filePath, name: path.basename(filePath), size: st.size }
    if (!isMedia(filePath)) return null
    return { path: filePath, name: path.basename(filePath), size: st.size, type: classify(filePath) }
  } catch (e) {
    return null
  }
})

ipcMain.handle('list-dir', (_e, dirPath, recursive) => {
  return scanFolder(dirPath, recursive !== false)
})

ipcMain.handle('classify-url', (_e, url) => {
  try {
    const ext = new URL(String(url)).pathname.split('.').pop().toLowerCase()
    for (const [type, exts] of Object.entries(MEDIA_EXT)) if (exts.includes(ext)) return type
  } catch (e) {}
  return null
})

// 设为默认打开方式：按需调用 .NET 助手写注册表关联（mp4 / png / mp3 等）。
// 仅在打包版可用（开发环境没有真正的 Sylphplay.exe，直接拒绝）；
// 且只在此 IPC 被触发时才运行，启动时绝不调用、也绝不拉起应用。
// 国庆彩蛋：`--101` 强制参数通道（真实日期通道在渲染层检测；两条独立，均如实响应）
ipcMain.handle('national-flag', () => process.argv.includes('--101'))
ipcMain.handle('set-default-app', async () => {
  const { execFile } = require('child_process')
  if (!IS_WIN || IS_X86) return { ok: false, unsupported: true }   // 关联助手仅 Windows x64 版提供
  if (!app.isPackaged) return { ok: false, dev: true }                    // 开发环境不识别
  const exe = process.execPath                                             // 打包后即 Sylphplay.exe
  const helper = path.join(process.resourcesPath, 'assoc-helper.exe')      // extraResources 打包位置
  if (!fs.existsSync(helper)) return { ok: false, missing: true }
  return new Promise((resolve) => {
    execFile(helper, [exe], { windowsHide: true }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: String(stderr || err.message || err) })
      else resolve({ ok: true, message: String(stdout || '').trim() })
    })
  })
})

function normalizeVersion(raw) {
  const text = String(raw || '').trim().replace(/^v/i, '')
  const match = text.match(/\d+(?:\.\d+){0,2}/)
  if (!match) return [0, 0, 0]
  const parts = match[0].split('.').map(v => Number.parseInt(v, 10) || 0)
  while (parts.length < 3) parts.push(0)
  return parts.slice(0, 3)
}
function forceUpdateDebugEnabled() {
  return process.argv.includes('--force-update-debug')
}
function compareVersions(a, b) {
  const av = normalizeVersion(a)
  const bv = normalizeVersion(b)
  for (let i = 0; i < 3; i++) {
    if (av[i] > bv[i]) return 1
    if (av[i] < bv[i]) return -1
  }
  return 0
}
function platformLabel() {
  const map = {
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux'
  }
  const os = map[process.platform] || process.platform
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  return `${os} ${arch}`
}
const UPDATE_MIRRORS = [
  'https://gh.dpik.top/',
  'https://github.starrlzy.cn/',
  'https://github.tbap.top/',
  'https://git.yylx.win/',
  'https://ghfile.geekertao.top/',
  'https://gh.llkk.cc/',
  'https://ghfast.top/',
  'https://ghproxy.ruanftrix.cn/'
]
function updateMirrorUrls(officialUrl) {
  if (!officialUrl) return []
  return UPDATE_MIRRORS.map(m => m + officialUrl)
}
async function probeUrlReachable(url, timeoutMs = 4000) {
  if (!url) return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Sylphplay/UpdateProbe' }
    })
    return res.ok || res.status === 206 || res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308
  } catch (e) {
    return false
  } finally {
    clearTimeout(timer)
  }
}
function getAssetForCurrentPlatform(release) {
  if (!release || !Array.isArray(release.assets)) return null
  const platform = process.platform
  const arch = process.arch
  const haystack = release.assets
    .map(item => ({ ...item, nameLower: String(item.name || '').toLowerCase() }))
    .filter(item => item.nameLower)

  const windowsPatterns = [
    ['win32', 'x64', ['windows-x64', 'win-x64', 'windows-x86_64', 'win-x86_64', 'win64']],
    ['win32', 'ia32', ['windows-ia32', 'win-ia32', 'windows-x86', 'win-x86', 'x86']],
    ['win32', 'arm64', ['windows-arm64', 'win-arm64']],
  ]
  const darwinPatterns = [
    ['darwin', 'x64', ['macos-x64', 'mac-x64', 'darwin-x64', 'osx-x64', 'macos-x86_64', 'darwin-x86_64']],
    ['darwin', 'arm64', ['macos-arm64', 'mac-arm64', 'darwin-arm64', 'osx-arm64']],
  ]
  const linuxPatterns = [
    ['linux', 'x64', ['linux-x64', 'linux-x86_64', 'x64', 'amd64']],
    ['linux', 'arm64', ['linux-arm64', 'aarch64', 'arm64']],
  ]
  const allPatterns = [...windowsPatterns, ...darwinPatterns, ...linuxPatterns]
  const targetPatterns = allPatterns.find(([p, a]) => p === platform && a === arch)
  const patterns = targetPatterns ? targetPatterns[2] : []
  const matched = haystack.find(item => patterns.some(p => item.nameLower.includes(p)))
  if (matched) return matched

  // 兜底：同平台 + 可执行文件类型优先
  const fallbackPatterns = {
    win32: ['.exe', 'setup', 'windows', 'win'],
    darwin: ['.dmg', 'macos', 'darwin', 'osx'],
    linux: ['linux', 'appimage', 'deb', 'rpm']
  }
  const fallback = fallbackPatterns[platform] || []
  return haystack.find(item => fallback.some(p => item.nameLower.includes(p))) || haystack[0] || null
}
ipcMain.handle('app:get-version', () => app.getVersion() || '0.0.0')
ipcMain.handle('app:check-update', async () => {
  const currentVersion = app.getVersion() || '0.0.0'
  try {
    const res = await axios.get('https://api.github.com/repos/RuanMingze/Sylphplay/releases/latest', {
      headers: {
        'User-Agent': `Sylphplay/${currentVersion}`,
        Accept: 'application/vnd.github+json'
      },
      timeout: 30000
    })
    const release = res && res.data ? res.data : {}
    const tagName = String(release.tag_name || '').trim()
    const latestVersion = tagName.replace(/^v/i, '')
    const asset = getAssetForCurrentPlatform(release)
    const officialUrl = asset ? (asset.browser_download_url || release.html_url) : (release.html_url || '')
    const mirrorUrls = updateMirrorUrls(officialUrl)
    const hasNewVersion = forceUpdateDebugEnabled() || compareVersions(latestVersion, currentVersion) > 0
    return {
      ok: true,
      currentVersion,
      latestVersion,
      tagName,
      hasNewVersion,
      supported: !!asset,
      platform: process.platform,
      arch: process.arch,
      platformLabel: platformLabel(),
      releaseUrl: release.html_url || '',
      officialUrl,
      mirrorUrls,
      downloadUrl: mirrorUrls[0] || officialUrl,
      assetName: asset ? asset.name : null,
      body: release.body || '',
      debugForce: forceUpdateDebugEnabled(),
      message: hasNewVersion
        ? `发现新版本 ${latestVersion}（当前 ${currentVersion}）`
        : `当前已是最新版本 ${currentVersion}`
    }
  } catch (error) {
    return {
      ok: false,
      currentVersion,
      error: error && error.message ? error.message : String(error)
    }
  }
})
ipcMain.handle('app:open-update-url', async (_e, payload) => {
  let urls = []
  if (typeof payload === 'string') urls = [payload]
  else if (payload && typeof payload === 'object') {
    if (payload.url) urls.push(payload.url)
    if (payload.officialUrl) urls.push(payload.officialUrl)
    if (Array.isArray(payload.mirrorUrls)) urls.push(...payload.mirrorUrls)
  }
  urls = [...new Set(urls.filter(Boolean))]
  if (!urls.length) return { ok: false, message: '缺少下载地址' }

  for (const url of urls) {
    const ok = await probeUrlReachable(url)
    if (ok) {
      try {
        await shell.openExternal(url)
        return { ok: true, url }
      } catch (error) {
        return { ok: false, message: error && error.message ? error.message : String(error) }
      }
    }
  }

  try {
    await shell.openExternal(urls[urls.length - 1])
    return { ok: true, url: urls[urls.length - 1] }
  } catch (error) {
    return { ok: false, message: error && error.message ? error.message : String(error) }
  }
})
function ensureUpdaterDir() {
  const dir = path.join(app.getPath('userData'), 'updates')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function normalizeInstallerPath(installerPath) {
  if (!installerPath || typeof installerPath !== 'string') return ''
  let value = installerPath.trim()
  if (!value) return ''
  if (value.startsWith('file://')) {
    try {
      const u = new URL(value)
      value = decodeURIComponent(u.pathname)
      if (process.platform === 'win32' && value.startsWith('/')) value = value.slice(1)
    } catch (e) {
      value = value.replace(/^file:\/\//, '')
    }
  }
  value = value.replace(/^\\\\/u, '')
  return value
}
function updateFileNameFromUrl(rawUrl) {
  if (!rawUrl) return 'Sylphplay-Update.exe'
  try {
    const u = new URL(rawUrl)
    const base = path.basename(u.pathname)
    if (base && base !== '/') return base
  } catch (e) {}
  return 'Sylphplay-Update.exe'
}
function getUpdateDownloadCandidates(payload) {
  let urls = []
  if (typeof payload === 'string') urls = [payload]
  else if (payload && typeof payload === 'object') {
    if (payload.url) urls.push(payload.url)
    if (payload.officialUrl) urls.push(payload.officialUrl)
    if (Array.isArray(payload.mirrorUrls)) urls.push(...payload.mirrorUrls)
  }
  return [...new Set(urls.filter(Boolean))]
}
async function streamDownloadFile(url, targetPath, onProgress) {
  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: 60000,
    maxRedirects: 10,
    headers: {
      'User-Agent': 'Sylphplay/Update',
      Accept: '*/*'
    },
    validateStatus: status => status >= 200 && status < 300
  })

  const total = Number(response.headers['content-length'] || 0)
  let downloaded = 0
  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(targetPath)
    response.data.on('data', chunk => {
      downloaded += chunk.length
      if (typeof onProgress === 'function') {
        const percent = total > 0 ? Math.round(downloaded * 100 / total) : undefined
        onProgress({ total, downloaded, percent })
      }
    })
    response.data.on('end', () => resolve())
    response.data.on('error', reject)
    writer.on('error', reject)
    writer.on('finish', () => resolve())
    response.data.pipe(writer)
  })
}
ipcMain.handle('app:download-update', async (_e, payload) => {
  const urls = getUpdateDownloadCandidates(payload)
  if (!urls.length) return { ok: false, message: '缺少下载地址' }

  const dir = ensureUpdaterDir()
  let lastError = null
  for (const url of urls) {
    const fileName = updateFileNameFromUrl(url)
    const targetPath = path.join(dir, fileName)
    try {
      await streamDownloadFile(url, targetPath, ({ total, downloaded, percent }) => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('app:update-download-progress', {
            url,
            total,
            downloaded,
            percent,
            fileName,
            stage: 'download'
          })
        }
      })
      if (win && !win.isDestroyed()) {
        win.webContents.send('app:update-ready', { installerPath: targetPath, fileName })
      }
      return { ok: true, installerPath: targetPath, fileName, url }
    } catch (error) {
      lastError = error
      try { fs.rmSync(targetPath, { force: true }) } catch (e) {}
      if (url === urls[urls.length - 1]) break
    }
  }
  return { ok: false, message: lastError && lastError.message ? lastError.message : '下载失败' }
})
ipcMain.handle('app:install-downloaded-update', async (_e, installerPath) => {
  const normalized = normalizeInstallerPath(installerPath)
  if (!normalized || !fs.existsSync(normalized)) {
    return { ok: false, message: '未找到已下载安装包' }
  }
  const child = spawn(process.execPath, [UPDATE_INSTALL_ARG, normalized], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
  setTimeout(() => { isQuitting = true; app.exit(0) }, 120)
  return { ok: true, installerPath }
})

app.whenReady().then(() => {
  trayOnClose = loadTrayOnClose()
  // Windows 任务栏图标正确归组（需与打包后 productName 一致）；仅 Windows 有效
  if (IS_WIN) app.setAppUserModelId('com.ruanftrix.sylphplay')
  // 阻止系统进入节能休眠，保证后台播放持续（播放时由渲染层通过 IPC 动态启用/释放更优，这里兜底启用）
  powerSaveBlocker.start('prevent-app-suspension')
  createWindow()
  createTray()   // 托盘：关闭到托盘后提供恢复与退出入口
  // 预热前台探针：Add-Type 首轮编译 C# 在部分机器上要 10 秒左右。
  // 提前启动并常驻（不随歌词窗口显隐重启），用户第一次按救命热键时快照已就绪。
  startLyricsForegroundProbe()
  // 首次启动即作为默认打开方式被调用：Windows/Linux 走 argv，
  // macOS 走 open-file 事件（就绪前已入队 pendingOpenFiles），两者合并后发给渲染层
  const startupFiles = [...pendingOpenFiles.splice(0), ...mediaFromArgv(process.argv)]
  if (startupFiles.length) {
    win.webContents.once('did-finish-load', () => win.webContents.send('open-files-launch', startupFiles))
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // 关闭到托盘时主窗口只是隐藏并未销毁，不会走到这里；只有显式退出才会真正关窗并退出
  if (isQuitting) app.quit()
})

/* ==================== 强制对齐 DLC ====================
 * 下载的 zip / 解压产物都放在 userData/dlc 下（可写、且不在 asar 内），保持
 * 「GUI exe 与 engine 目录相邻」的结构，C# 端会自动把 exe 所在目录识别为 DLC 根。
 */
// DLC 下载源：多镜像自动竞速 + 失败自动换源。
// 镜像统一为「前缀 + 完整 GitHub 地址」形式；运行时先并发探测、按延迟排序，再逐个尝试下载，
// 自建节点放最后做兜底。增删镜像只改这个数组即可（正式发布换公司服务器时也只改这里）。
const DLC_GH_PATH = 'https://github.com/ruanmz/Sylphplay/releases/download/1.0.0/Sylphplay-AlignDLC-x86_64.zip'
const DLC_MIRRORS = [
  'https://gh.dpik.top/',
  'https://github.starrlzy.cn/',
  'https://github.tbap.top/',
  'https://git.yylx.win/',
  'https://ghfile.geekertao.top/',
  'https://gh.llkk.cc/',
  'https://ghfast.top/',
  'https://ghproxy.ruanftrix.cn/'   // 自建兜底
]
const dlcCandidateUrls = () => DLC_MIRRORS.map(m => m + DLC_GH_PATH)

// 探测单个镜像是否可达：发一个 1 字节 Range 请求，拿到响应头即算通，随即取消 body
// （不真正下载文件）。返回「响应延迟(ms)」，不可达返回 null。
async function probeMirror(url, timeoutMs) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal: ctrl.signal, redirect: 'follow' })
    const ok = res.ok || res.status === 206
    try { if (res.body) res.body.cancel() } catch (e) {}
    return ok ? (Date.now() - t0) : null
  } catch (e) {
    return null
  } finally {
    clearTimeout(timer)
  }
}
// 并发探测所有镜像，按延迟升序返回；不可达的排在最后（仍作为兜底尝试一次）
async function orderMirrorsByLatency() {
  const urls = dlcCandidateUrls()
  const results = await Promise.all(urls.map(async (u) => ({ u, ms: await probeMirror(u, 4000) })))
  results.sort((a, b) => (a.ms == null ? Infinity : a.ms) - (b.ms == null ? Infinity : b.ms))
  return results.map(r => r.u)
}

function dlcRootDir() {
  return path.join(app.getPath('userData'), 'dlc')
}
function dlcZipPath() { return path.join(dlcRootDir(), 'align-dlc.zip') }
const dlcExtractedDir = () => path.join(dlcRootDir(), 'SylphplayAlignDLC')

// 返回 DLC 是否已准备好（能找到对齐引擎）+ 是否正在下载（供渲染层持久还原状态）
ipcMain.handle('dlc:status', () => {
  if (!IS_WIN) return { ok: true, installed: false, downloading: false, unsupported: true }  // 非 Windows 不提供 DLC
  try { return { ok: true, installed: !!alignEngine(), downloading: dlcBusy } }
  catch (e) { return { ok: true, installed: false, downloading: dlcBusy, error: String(e && e.message || e) } }
})

const axios = require('axios')

// 用 axios 在主进程内流式下载：写入 <zip>.part，失败/取消都保留它，
// 下次（或换源后）发 Range 请求从断点续传，不会从 0 开始。
// 失败 reject；err.fatal=true 表示「线路不可用」（DNS 挂、403/404），只有它会触发换源。
async function axiosDownload(url, zipPath, onProgress, signal) {
  const part = zipPath + '.part'
  let start = 0
  try { start = fs.statSync(part).size } catch (e) { start = 0 }
  const headers = { 'User-Agent': 'Sylphplay/1.0' }
  if (start > 0) headers.Range = 'bytes=' + start + '-'
  let res
  try {
    res = await axios.get(url, {
      responseType: 'stream', headers, signal,
      timeout: 60000,          // 60s 无数据即中断（卡住检测），而不是无限等待
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 300
    })
  } catch (e) {
    throw classifyAxios(e)
  }
  // 服务器忽略 Range 返回 200：断点无效，整段重写
  const resume = res.status === 206 && start > 0
  if (start > 0 && !resume) start = 0
  const total = (Number(res.headers['content-length']) || 0) + start
  let got = start
  if (total && got) onProgress(got, total)
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(part, { flags: resume ? 'a' : 'w' })
    let settled = false
    const fail = (e) => { if (settled) return; settled = true; try { res.data.destroy() } catch (_) {}; reject(e) }
    res.data.on('data', (chunk) => { got += chunk.length; onProgress(got, total) })
    res.data.on('error', fail)
    ws.on('error', fail)
    ws.on('finish', () => { if (!settled) { settled = true; resolve() } })
    res.data.pipe(ws)
  })
  if (total && got < total) throw new Error('下载中断（' + got + ' / ' + total + ' 字节）')
  fs.renameSync(part, zipPath)
}

// axios 错误 → 普通中断 / 「线路不可用」（fatal）
function classifyAxios(e) {
  const status = e && e.response && e.response.status
  if (status) {
    const err = new Error('HTTP ' + status)
    err.fatal = [400, 401, 403, 404, 410].includes(status)
    return err
  }
  const err = new Error((e && e.message) || String(e))
  err.fatal = ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ERR_NAME_NOT_RESOLVED'].includes(e && e.code)
  return err
}
// 当前下载的取消控制器（供「取消下载」中断），null 表示当前没有下载在跑
let dlcAbort = null
// 应用退出时中断下载
app.on('before-quit', () => {
  dlcCancelled = true
  if (dlcAbort) { try { dlcAbort.abort() } catch (e) {} }
  // 释放歌词窗口占用的资源：全局热键、置顶保持、前台探测子进程
  try { stopLyricsInputGuards() } catch (e) {}
  try { stopLyricsForegroundProbe() } catch (e) {}
})

// 清理下载中间产物：zip 本体、断点文件与历史分片残留
function cleanDlcTmp(zipPath) {
  const dir = path.dirname(zipPath)
  const base = path.basename(zipPath)
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f === base || f === base + '.part' || f.startsWith(base + '.tmp')) fs.rmSync(path.join(dir, f), { force: true })
    }
  } catch (e) {}
}

// 单次下载保护，避免重复并发触发
let dlcBusy = false
let dlcCancelled = false
ipcMain.handle('dlc:download', async () => {
  if (!IS_WIN || IS_X86) return { ok: false, unsupported: true, message: '强制对齐功能仅支持 Windows x64（.NET 10 已砍 win-x86 RID）' }
  if (dlcBusy) return { ok: false, busy: true, message: '下载进行中，请稍候' }
  dlcBusy = true
  dlcCancelled = false
  dlcAbort = new AbortController()
  const { execFile } = require('child_process')
  let timer = null
  try {
    const zipPath = dlcZipPath()
    const target = dlcExtractedDir()
    fs.mkdirSync(dlcRootDir(), { recursive: true })
    // 清理旧 zip 与旧解压产物，确保干净、不残留过期版本（保留 .part 以支持断点续传）
    for (const p of [zipPath, target]) { try { fs.rmSync(p, { recursive: true, force: true }) } catch (e) {} }
    fs.mkdirSync(path.dirname(zipPath), { recursive: true })

    const send = (phase, pct, msg, extra) => {
      try { win && win.webContents.send('dlc:progress', Object.assign({ phase, pct, message: msg }, extra || {})) } catch (e) {}
    }

    // —— 下载统计：下载层每个数据块只更新内部状态，主进程每 800ms 统一推给界面 ——
    // 瞬时速度做指数平滑避免数字乱跳；1.5s 没有新数据就显示为 0（卡住时能看出来）。
    const stat = { pct: 0, got: 0, total: 0, speed: 0 }
    let phaseMsg = '正在选择最快镜像…'
    let lastDataAt = 0, sampleAt = 0, sampleGot = 0
    const onProgress = (got, total) => {
      if (total > 0) stat.total = total
      stat.got = got
      stat.pct = total > 0 ? Math.min(99, Math.round(got * 100 / total)) : 0
      lastDataAt = Date.now()
    }
    const pushStat = () => send('download', stat.pct, phaseMsg,
      { got: stat.got, total: stat.total, speed: Math.max(0, stat.speed) })
    timer = setInterval(() => {
      const now = Date.now()
      if (sampleAt && now > sampleAt) {
        const inst = (stat.got - sampleGot) / ((now - sampleAt) / 1000)
        stat.speed = stat.speed ? stat.speed * 0.6 + inst * 0.4 : inst
      }
      if (!lastDataAt || now - lastDataAt > 1500) stat.speed = 0
      sampleAt = now; sampleGot = stat.got
      pushStat()
    }, 800)
    send('download', 0, phaseMsg)

    // —— 在主进程内用 axios 流式下载 ——
    // 先并发探测所有镜像按延迟排序，再用最快的那个下载。
    // 只有「线路本身不可用」（域名挂了、HTTP 403/404）才换源；普通中断不换源。
    const urls = await orderMirrorsByLatency()
    let lastErr = null
    let downloaded = false
    for (let i = 0; i < urls.length && !downloaded; i++) {
      if (dlcCancelled) break
      const url = urls[i]
      let host = url
      try { host = new URL(url).host } catch (e) {}
      phaseMsg = `下载中（${host}）`
      stat.pct = 0; stat.got = 0; stat.speed = 0
      lastDataAt = 0; sampleAt = 0; sampleGot = 0
      pushStat()
      try {
        await axiosDownload(url, zipPath, onProgress, dlcAbort.signal)
        downloaded = true
      } catch (e) {
        lastErr = e
        if (dlcCancelled) break
        // 只有「线路本身不可用」（域名挂了、HTTP 403/404）才换源。
        // 普通中断不换源：换源等于从 0 重下，得不偿失，直接失败让用户重试即可。
        if (!e.fatal) break
        if (i + 1 < urls.length) {
          phaseMsg = `${host} 不可用，切换备用镜像…`
          send('download', 0, phaseMsg)
        }
      }
    }
    if (dlcCancelled) {
      cleanDlcTmp(zipPath)
      return { ok: false, cancelled: true, message: '已取消下载' }
    }
    if (!downloaded) throw lastErr || new Error('所有镜像均下载失败')

    clearInterval(timer); timer = null
    send('download', 95, '下载完成，正在解压…')

    // —— 解压：Windows 自带 Expand-Archive（免第三方依赖，与 asar 无关）——
    await new Promise((resolve, reject) => {
      execFile('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${target}' -Force`], { windowsHide: true }, (err) => err ? reject(new Error('解压失败：' + (err && err.message || err))) : resolve())
    })

    // 清掉下载的 zip（按需求：解压好就删掉 zip）
    try { fs.rmSync(zipPath, { force: true }) } catch (e) {}

    if (!alignEngine()) throw new Error('解压完成但未找到对齐引擎，请检查 DLC 包结构')
    send('done', 100, '完成')
    return { ok: true, installed: true }
  } catch (e) {
    return { ok: false, message: String(e && e.message || e) }
  } finally {
    if (timer) clearInterval(timer)
    dlcAbort = null
    dlcBusy = false
  }
})

// 取消下载：中断 axios 请求，下载循环看到 cancelled 标记后清理半成品
ipcMain.handle('dlc:cancel', () => {
  if (!IS_WIN) return { ok: false, unsupported: true }
  if (!dlcBusy || !dlcAbort) return { ok: false, message: '当前没有正在进行的下载' }
  dlcCancelled = true
  try { dlcAbort.abort() } catch (e) {}
  return { ok: true }
})

// DLC 菜单入口：打开内置强制对齐窗口（不再启动 DLC 里的 C# GUI）
ipcMain.handle('dlc:open', () => {
  if (!IS_WIN) return { ok: false, unsupported: true }
  openAlignWin(alignTheme); return { ok: true }
})

// 删除已解压的 DLC（保留目录，删除内容）
ipcMain.handle('dlc:remove', () => {
  if (!IS_WIN) return { ok: false, unsupported: true }
  try {
    const dir = dlcExtractedDir()
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    try { fs.rmSync(dlcZipPath(), { force: true }) } catch (e) {}
    try { fs.rmSync(dlcZipPath() + '.part', { force: true }) } catch (e) {}
    return { ok: true }
  } catch (e) { return { ok: false, message: String(e && e.message || e) } }
})

/* ==================== 强制对齐（内置 GUI） ====================
 * 界面逻辑移植自 DLC 里的 C# GUI，引擎仍然用 DLC 的 align_engine.exe。
 * 引擎用法：align_engine.exe --audio <音频> --lrc <歌词> --out <结果json> [--language zh]
 * 结果 JSON：{ lines: [{ text, start, words: [{ char, start }] }] }
 */
const os = require('os')
const crypto = require('crypto')

const ALIGN_AUDIO_EXT = ['.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.wma', '.mp4']
const ALIGN_LANG_CODE = { '中文 (zh)': 'zh', '英语 (en)': 'en', '日语 (ja)': 'ja', '韩语 (ko)': 'ko' }

// 语言标签 -> 引擎语言代码（自动检测返回 null）
const alignLangCode = (label) => ALIGN_LANG_CODE[label] || null

// 在已解压的 DLC 里定位引擎；找不到返回 null
function alignEngine() {
  const root = dlcExtractedDir()
  if (!fs.existsSync(root)) return null
  const hits = []
  const walk = (d) => {
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch (e) { return }
    for (const en of ents) {
      const p = path.join(d, en.name)
      if (en.isDirectory()) walk(p)
      else if (en.name.toLowerCase() === 'align_engine.exe') hits.push(p)
    }
  }
  walk(root)
  if (hits.length) return { cmd: hits[0], args: [], packed: true }
  // 回退：Python 源码 / venv
  const script = path.join(root, 'python', 'align_engine.py')
  if (fs.existsSync(script)) {
    const venv = path.join(root, 'python', '.venv', 'Scripts', 'python.exe')
    return fs.existsSync(venv) ? { cmd: venv, args: [script], packed: false }
                              : { cmd: 'python', args: [script], packed: false }
  }
  return null
}

// 编码识别：BOM（UTF-8 / UTF-16）→ 严格 UTF-8 → GB18030（兼容 GBK 与韩日字符）
function alignDecode(buf) {
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    try { return new TextDecoder('utf-16le').decode(buf.subarray(2)) } catch (e) {}
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    try { return new TextDecoder('utf-16be').decode(buf.subarray(2)) } catch (e) {}
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(buf.subarray(3))
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) }
  catch (e) {
    try { return new TextDecoder('gb18030').decode(buf) } catch (e2) { return new TextDecoder('utf-8').decode(buf) }
  }
}
function alignReadText(p) {
  try { return alignDecode(fs.readFileSync(p)) } catch (e) { return '' }
}

// 带编码识别的解码：返回 { text, enc }，enc 用于回写时保持与原文件一致
function alignDecodeDetailed(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), enc: 'utf8bom' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), enc: 'utf8' }
  } catch (e) {
    try {
      return { text: new TextDecoder('gb18030').decode(buf), enc: 'gb18030' }
    } catch (e2) {
      return { text: buf.toString('utf8'), enc: 'utf8' }
    }
  }
}
// 按指定编码写回：GBK 原文件必须仍是 GBK，否则用户在旧播放器/编辑器里会看到乱码
function alignEncodeBuffer(text, enc) {
  if (enc === 'utf8bom') return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])
  if (enc === 'gb18030') {
    const buf = iconv.encode(text, 'gb18030')
    return buf && buf.length ? buf : Buffer.from(text, 'utf8')
  }
  return Buffer.from(text, 'utf8')
}

// 元信息标签（[ti:][ar:][offset:] 等），排除 [mm:ss] 时间行
function alignIsMetadataTag(line) {
  const t = line.trim()
  if (t.length < 3 || t[0] !== '[') return false
  const close = t.indexOf(']')
  if (close < 2) return false
  const key = t.slice(1, close)
  if (key.startsWith(':')) return false
  if (/^\d{1,2}[:：]\d{2}/.test(key)) return false
  return true
}
// 提取原歌词头部（保留 [ti:][ar:] 等，输出时拼回去）
function alignReadHeader(p) {
  const text = alignReadText(p)
  if (!text) return ''
  let out = ''
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (alignIsMetadataTag(line)) out += line + '\n'
  }
  return out
}

const ALIGN_TIME_TAG = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g

// 是否已是导出后的逐字（增强）格式：时间标签出现在文字之间
function alignIsAlreadyAligned(p) {
  if (!p || !fs.existsSync(p)) return false
  const text = alignReadText(p)
  if (!text) return false
  let timed = 0, wordLevel = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || alignIsMetadataTag(line)) continue
    let hasTag = false, midTag = false
    ALIGN_TIME_TAG.lastIndex = 0
    let m
    while ((m = ALIGN_TIME_TAG.exec(line))) {
      hasTag = true
      if (m.index > 0 && line[m.index - 1] !== ']') { midTag = true; break }
    }
    if (!hasTag) continue
    timed++
    if (midTag) wordLevel++
  }
  return timed >= 3 && wordLevel * 2 >= timed
}

// 秒 -> [mm:ss.xx]
function alignFormatTime(sec) {
  if (!(sec > 0)) sec = 0
  let mm = Math.floor(sec / 60)
  let ss = Math.floor(sec % 60)
  let cs = Math.round((sec - Math.floor(sec)) * 100)
  if (cs >= 100) { cs = 0; ss++; if (ss >= 60) { ss = 0; mm++ } }
  const p2 = (n) => String(n).padStart(2, '0')
  return `${p2(mm)}:${p2(ss)}.${p2(cs)}`
}

// 解析引擎 JSON 的 lines（取行文本 + 逐字时间轴）
function alignParseLines(json) {
  const list = []
  let doc
  try { doc = JSON.parse(json) } catch (e) { return list }
  if (!doc || !Array.isArray(doc.lines)) return list
  for (const e of doc.lines) {
    const text = ((e && e.text) || '').trim()
    if (!text) continue
    const units = []
    if (e && Array.isArray(e.words)) {
      for (const w of e.words) {
        const ch = (w && w.char) || ''
        if (!ch) continue
        units.push({ char: ch, start: Number(w.start) || 0 })
      }
    }
    list.push({ start: Number(e.start) || 0, text, units })
  }
  return list
}

/* ---------- 逐字导出：空格还原 ---------- */
// 空格标记：引擎输出的 words 只含可见字符，而 line.text 保留原始空格，
// 所以空格位置直接从 text 还原，不需要再读原 LRC。
// 没有这个标记，「七里香 - 周杰伦」会被压成「七里香-周杰伦」。
const LRC_SPACE_TAG = '<sylphlrc:space>'

// 把「逐字/逐词时间轴 + 原文」组装成内联 LRC：
//   [t]字[t]<sylphlrc:space>[t]词 …
// 引擎输出的 words 粒度不固定（中文常按字、英文可能整词），所以这里按「字符流」对齐：
// 遍历每个 word，先把它的起始时间与它在原文中前面的空白对齐，再原样输出该 word。
// 空格带自己的时间戳（沿用前一个词），保证时间轴无缺口、解析侧与字完全同构。
function buildWordLrcLine(units, origText, style) {
  const words = []
  for (const u of units) {
    const c = String(u && u.char == null ? '' : u.char)
    if (!c) continue
    words.push({ char: c, t: Number(u.start) || 0 })
  }
  if (!words.length) return { line: '', spaces: 0, exact: false }
  const wrap = (t) => (style === 'angle' ? `<${alignFormatTime(t)}>` : `[${alignFormatTime(t)}]`)
  const src = String(origText == null ? '' : origText)
  if (!src) {
    return { line: words.map(w => wrap(w.t) + w.char).join(''), spaces: 0, exact: false }
  }
  let out = ''
  let ti = 0
  let spaces = 0
  let dirty = 0
  let lastT = words[0].t
  for (const w of words) {
    // 词前的空白 → 空格标记
    while (ti < src.length && /\s/.test(src[ti])) {
      out += wrap(lastT) + LRC_SPACE_TAG
      spaces++
      ti++
    }
    // 消费原文中与该词对应的字符；遇到词内空格也补标记，字符不一致则以词为准跳过
    let mi = 0
    while (mi < w.char.length && ti < src.length) {
      const sc = src[ti]
      if (/\s/.test(sc)) {
        out += wrap(lastT) + LRC_SPACE_TAG
        spaces++
        ti++
        continue
      }
      if (sc === w.char[mi]) { ti++; mi++; continue }
      dirty++
      ti++
    }
    out += wrap(w.t) + w.char
    lastT = w.t
  }
  // 原文尾部残留（标点差异等）会让 ti 提前停住，视为不完全匹配
  const exact = dirty === 0 && ti >= src.length
  return { line: out, spaces, exact }
}

// 组装 LRC：增强=每字内联 [mm:ss.xx]（空格写成 <sylphlrc:space>）；简单=[行时间]整行
function alignBuildLrc(lines, enhanced) {
  let out = ''
  let spaces = 0
  let spaceWarn = false
  for (const line of lines) {
    if (enhanced && line.units.length) {
      const built = buildWordLrcLine(line.units, line.text)
      out += built.line
      spaces += built.spaces
      // text 有内容却与 words 对不齐 → 空格可能丢失，记录以便界面提示
      if (!built.exact && String(line.text || '').trim()) spaceWarn = true
    } else {
      out += `[${alignFormatTime(line.start)}]${line.text}`
    }
    out += '\n'
  }
  return { text: out, spaces, spaceWarn }
}

// 把强制对齐引擎输出的 JSON（{lines:[{text,start,words:[{char,start}]}]}）
// 转成本应用的逐字 LRC：[t]字[t]<sylphlrc:space>[t]字 …
// 空格按 JSON 自带的 line.text 还原（引擎 words 只含可见字符，不带空格）。
// 返回 null 表示不是可识别的对齐 JSON。
function jsonLyricsToLrc(text) {
  let doc
  try { doc = JSON.parse(String(text || '')) } catch (e) { return null }
  if (!doc || !Array.isArray(doc.lines) || !doc.lines.length) return null
  const lines = alignParseLines(JSON.stringify(doc))
  if (!lines.length) return null
  return alignBuildLrc(lines, true).text
}

/* ---------- 恢复空格：给「已对齐但丢了空格」的 LRC 补 <sylphlrc:space> ---------- */
// 解析一行逐字 LRC，兼容方括号 [t] 与尖括号 <t> 两种标签风格
function parseAlignedLine(line) {
  const segs = []
  let style = null
  let i = 0
  const toTime = (inner) => {
    const m = /^(\d{1,3})[:：](\d{1,2})(?:[.:](\d{1,3}))?$/.exec(String(inner || '').trim())
    if (!m) return null
    const frac = m[3] ? (+m[3]) / Math.pow(10, String(m[3]).length) : 0
    return (+m[1]) * 60 + (+m[2]) + frac
  }
  while (i < line.length) {
    const ch = line[i]
    if (ch === '[' || ch === '<') {
      const close = line.indexOf(ch === '[' ? ']' : '>', i + 1)
      if (close > i) {
        const inner = line.slice(i + 1, close)
        if (ch === '<' && inner.trim().toLowerCase() === 'sylphlrc:space') {
          segs.push({ kind: 'space' })
          i = close + 1
          continue
        }
        const t = toTime(inner)
        if (t != null) {
          if (!style) style = ch === '[' ? 'bracket' : 'angle'
          segs.push({ kind: 'time', t, text: '' })
          i = close + 1
          continue
        }
      }
    }
    if (!segs.length) { i++; continue }
    segs[segs.length - 1].text += ch
    i++
  }
  const hasTime = segs.some(s => s.kind === 'time')
  return hasTime ? { style: style || 'bracket', segs } : null
}

// 用原文的文本重建一行的空格位置，保留原行的标签风格与词粒度
function restoreLineSpaces(line, origText) {
  const parsed = parseAlignedLine(line)
  if (!parsed) return { line, spaces: 0, changed: false }
  const units = []
  for (const s of parsed.segs) {
    if (s.kind !== 'time') continue
    const text = String(s.text || '')
    if (!text || !text.trim()) continue
    units.push({ char: text, start: s.t })
  }
  if (!units.length) return { line, spaces: 0, changed: false }
  const built = buildWordLrcLine(units, origText, parsed.style)
  return { line: built.line, spaces: built.spaces, changed: built.spaces > 0 }
}

// 取原 LRC 的纯文本行（顺序与对齐结果一致），用于逐行还原空格
function origPlainLines(text) {
  const out = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim() || alignIsMetadataTag(line)) continue
    const plain = line
      .replace(ALIGN_TIME_TAG, '')
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '')
      .replace(new RegExp(LRC_SPACE_TAG, 'gi'), ' ')
      .trim()
    if (plain) out.push(plain)
  }
  return out
}

// 对一对文件执行恢复：读「对齐后 LRC」+「原 LRC」，回写对齐后 LRC。
// 输出编码跟随原 LRC，保证与原歌词文件一致（GBK 原文件仍是 GBK）。
function alignRestorePair(alignedPath, origPath) {
  const origInfo = alignDecodeDetailed(fs.readFileSync(origPath))
  const alignedInfo = alignDecodeDetailed(fs.readFileSync(alignedPath))
  const origLines = origPlainLines(origInfo.text)
  let idx = 0
  let spaces = 0
  const outLines = alignedInfo.text.split(/\r?\n/).map((line) => {
    if (!line.trim() || alignIsMetadataTag(line)) return line
    const orig = origLines[idx++]
    if (!orig) return line
    const r = restoreLineSpaces(line, orig)
    spaces += r.spaces
    return r.line
  })
  if (spaces > 0) {
    fs.writeFileSync(alignedPath, alignEncodeBuffer(outLines.join('\n'), origInfo.enc))
  }
  return { spaces, enc: origInfo.enc }
}

// 转换工具：JSON 文本 -> 逐字 LRC 文本
ipcMain.handle('align:json-to-lrc', (_e, text) => {
  const lrc = jsonLyricsToLrc(text)
  if (lrc == null) {
    return { ok: false, message: '无法识别这段 JSON：需要 { lines: [{ text, start, words: [{ char, start }] }] }' }
  }
  return { ok: true, lrc }
})

// 转换工具：另存为 .lrc（新建文件统一 UTF-8）
ipcMain.handle('align:save-lrc', async (_e, payload) => {
  const content = String((payload && payload.content) || '')
  if (!content) return { ok: false, message: '没有可保存的内容' }
  const r = await dialog.showSaveDialog(alignWin || win, {
    title: '保存转换后的 LRC',
    defaultPath: String((payload && payload.defaultName) || 'lyrics.lrc'),
    filters: [{ name: 'LRC 歌词', extensions: ['lrc'] }, { name: '文本文件', extensions: ['txt'] }]
  })
  if (r.canceled || !r.filePath) return { ok: false, canceled: true }
  try {
    fs.writeFileSync(r.filePath, Buffer.from(content, 'utf8'))
    return { ok: true, path: r.filePath }
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) }
  }
})

// 选择 LRC 文件（可多选），供恢复工具配对
ipcMain.handle('align:pick-lrc', async () => {
  const r = await dialog.showOpenDialog(alignWin || win, {
    title: '选择 LRC 文件（可多选）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'LRC 歌词', extensions: ['lrc'] }, { name: '所有文件', extensions: ['*'] }]
  })
  if (r.canceled) return []
  return r.filePaths
})

// 批量恢复空格：按文件名配对（对齐后 LRC ↔ 同名原 LRC）
ipcMain.handle('align:restore-spaces', async (_e, payload) => {
  const aligned = Array.isArray(payload && payload.aligned) ? payload.aligned.filter(p => typeof p === 'string') : []
  const orig = Array.isArray(payload && payload.orig) ? payload.orig.filter(p => typeof p === 'string') : []
  if (!aligned.length || !orig.length) return { ok: false, message: '请先选择「对齐后的 LRC」与「原 LRC」' }
  const byBase = new Map()
  for (const p of orig) byBase.set(path.basename(p).toLowerCase(), p)
  const results = []
  for (const a of aligned) {
    const o = byBase.get(path.basename(a).toLowerCase())
    if (!o) {
      results.push({ file: path.basename(a), ok: false, message: '找不到同名原 LRC' })
      continue
    }
    try {
      const r = alignRestorePair(a, o)
      results.push({
        file: path.basename(a),
        ok: true,
        spaces: r.spaces,
        enc: r.enc,
        message: r.spaces > 0 ? ('已恢复 ' + r.spaces + ' 个空格') : '没有可恢复的空格'
      })
    } catch (e) {
      results.push({ file: path.basename(a), ok: false, message: String((e && e.message) || e) })
    }
  }
  return { ok: true, results }
})

// 批量扫描音频 / 找同名歌词
function alignScanAudio(dir, recursive) {
  const out = []
  const walk = (d) => {
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch (e) { return }
    for (const en of ents) {
      const p = path.join(d, en.name)
      if (en.isDirectory()) { if (recursive) walk(p) }
      else if (en.isFile() && ALIGN_AUDIO_EXT.includes(path.extname(en.name).toLowerCase())) out.push(p)
    }
  }
  walk(dir)
  out.sort((a, b) => a.localeCompare(b))
  return out
}
function alignFindPairedLrc(audio) {
  const guess = audio.replace(/\.[^.\\/]+$/, '.lrc')
  if (fs.existsSync(guess)) return guess
  const dir = path.dirname(audio)
  const base = path.basename(audio).replace(/\.[^.]+$/, '').toLowerCase()
  try {
    const hit = fs.readdirSync(dir).find(f =>
      f.toLowerCase().endsWith('.lrc') && path.basename(f, path.extname(f)).toLowerCase() === base)
    return hit ? path.join(dir, hit) : null
  } catch (e) { return null }
}

/* —— 运行状态 —— */
let alignWin = null
let alignTheme = 'dark'
let alignBusy = false
let alignCancelled = false
const alignChildren = new Set()
let alignResults = []      // [{ audio, lrc, ok, skipped, note, outLrc, json }]

function alignSend(channel, payload) {
  try { if (alignWin && !alignWin.isDestroyed()) alignWin.webContents.send(channel, payload) } catch (e) {}
}

// 用系统对话框选文件/文件夹（挂在对齐窗口上）
async function alignPick(kind, recursive) {
  const parent = (alignWin && !alignWin.isDestroyed()) ? alignWin : win
  if (kind === 'folder') {
    const r = await dialog.showOpenDialog(parent, { title: '选择文件夹（批量对齐）', properties: ['openDirectory'] })
    if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true }
    const dir = r.filePaths[0]
    const audios = alignScanAudio(dir, !!recursive)
    return { ok: true, dir, count: audios.length, paired: audios.filter(a => alignFindPairedLrc(a)).length }
  }
  if (kind === 'files') {
    // 中间档：一次多选音频，按同名 .lrc 自动配对（既不用一个个选，也不用被迫扫整个文件夹）
    const r = await dialog.showOpenDialog(parent, {
      title: '选择多个音频（按同名 .lrc 自动配对）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '音频文件', extensions: ALIGN_AUDIO_EXT.map(e => e.replace(/^\./, '')) }]
    })
    if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true }
    // 去重：同一个文件在对话框里多选两次也只算一次
    const seen = new Set()
    const audios = []
    for (const p of r.filePaths) {
      const key = p.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (!ALIGN_AUDIO_EXT.includes(path.extname(p).toLowerCase())) continue
      audios.push(p)
    }
    if (!audios.length) return { ok: false, message: '选中的文件里没有可对齐的音频' }
    const items = audios.map(a => ({ audio: a, name: path.basename(a), lrc: alignFindPairedLrc(a) }))
    return {
      ok: true,
      paths: audios,
      count: audios.length,
      paired: items.filter(i => i.lrc).length,
      items
    }
  }
  const filters = kind === 'audio'
    ? [{ name: '音频文件', extensions: ['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'mp4'] }]
    : [{ name: 'LRC 歌词', extensions: ['lrc'] }]
  const r = await dialog.showOpenDialog(parent, {
    title: kind === 'audio' ? '选择音频' : '选择歌词（可选）',
    properties: ['openFile'], filters
  })
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true }
  return { ok: true, path: r.filePaths[0] }
}

// 处理单个文件：读头部 → 判断是否已对齐 → 调引擎 → 组装 LRC
async function alignRunOne(it, engine, opts) {
  const tag = path.basename(it.audio)
  if (!fs.existsSync(it.lrc)) { it.note = '歌词文件不存在'; return }
  if (alignIsAlreadyAligned(it.lrc)) { it.skipped = true; it.note = '已是导出后的逐字格式，跳过'; return }
  const header = alignReadHeader(it.lrc)
  const outJson = path.join(os.tmpdir(), 'sylph_align_' + crypto.randomUUID().replace(/-/g, '') + '.json')
  // 模型缓存目录显式指定到可写的 userData，避免继承 Sylphplay 的工作目录（打包后可能不可写）
  const workDir = path.join(dlcRootDir(), '.dlc_work')
  try { fs.mkdirSync(workDir, { recursive: true }) } catch (e) {}
  const args = [...engine.args, '--audio', it.audio, '--lrc', it.lrc, '--out', outJson, '--work', workDir]
  const lang = alignLangCode(opts.language)
  if (lang) args.push('--language', lang)
  const strength = typeof opts.strength === 'number' ? opts.strength : 0.9
  args.push('--match-strength', strength.toString())

  let stdout = '', lastPush = 0
  // 对齐日志的合并缓冲：tqdm 按 \r 高频刷新，逐行发 IPC 会把主进程事件循环占满
  let logBuf = ''
  let logTimer = null
  const flushLog = () => {
    logTimer = null
    if (!logBuf) return
    const payload = logBuf
    logBuf = ''
    alignSend('align:log', payload)
  }
  const env = Object.assign({}, process.env, {
    // 模型走国内镜像；本机常缺 CA，关掉 SSL 校验与证书包
    HF_ENDPOINT: 'https://hf-mirror.com',
    HF_HUB_DISABLE_SSL_VERIFICATION: '1',
    CURL_CA_BUNDLE: '',
    // 关键：Python 被管道捕获时 stdout/stderr 会变成块缓冲，进度要等到进程结束才吐出来，
    // 看起来就是「捕获不到引擎输出」。强制无缓冲 + UTF-8，才能实时拿到 whisperx/tqdm 的进度。
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1'
  })
  // 引擎输出是混合编码：whisperx 的日志行是 UTF-8，而引擎自己打印的 JSON 行走 Windows
  // 本地代码页（GBK）。固定按 UTF-8 流式解码会把中文整段变成 U+FFFD（界面/日志里的乱码）。
  // 这里以「行」为单位判定编码：整行能严格按 UTF-8 解码就用 UTF-8，否则回退 GB18030。
  // 按行判定同时解决了两件事：多字节字符被拆到两个 chunk、以及不同编码的行互相污染。
  const makeLineDecoder = () => {
    let pending = Buffer.alloc(0)
    const decodeLine = (buf) => {
      if (!buf.length) return ''
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) }
      catch (e) { return new TextDecoder('gb18030').decode(buf) }
    }
    return {
      push(chunk) {
        pending = Buffer.concat([pending, chunk])
        let text = ''
        let start = 0
        for (let i = 0; i < pending.length; i++) {
          const b = pending[i]
          if (b === 0x0A || b === 0x0D) {
            text += decodeLine(pending.subarray(start, i)) + String.fromCharCode(b)
            start = i + 1
          }
        }
        pending = pending.subarray(start)
        // 兜底：迟迟不换行的超长输出先吐出来，避免缓冲无限增长
        if (pending.length > 512 * 1024) { text += decodeLine(pending); pending = Buffer.alloc(0) }
        return text
      },
      flush() {
        const text = decodeLine(pending)
        pending = Buffer.alloc(0)
        return text
      }
    }
  }
  const decOut = makeLineDecoder()
  const decErr = makeLineDecoder()
  const noteChunk = (isErr, s) => {
    if (!s) return
    // 引擎（tqdm）会按 \r 高频刷进度，逐行发 IPC 会把主进程事件循环塞满，
    // 连歌词窗口的拖动/点击都会被排到后面。这里按 120ms 合并成一批再推。
    logBuf += '[' + tag + ']' + (isErr ? '[err] ' : ' ') + s
    if (!logTimer) logTimer = setTimeout(flushLog, 120)
    if (logBuf.length > 65536) flushLog()
    const parts = s.split(/[\r\n]+/).filter(Boolean)
    if (!parts.length) return
    const now = Date.now()
    if (now - lastPush > 400) {
      lastPush = now
      alignSend('align:tick', { file: tag, line: parts[parts.length - 1].slice(0, 120) })
    }
  }
  // 引擎启动到出第一行输出之间可能很久（首次还要下模型），先给个明确提示，别让界面看起来没反应
  alignSend('align:tick', { file: tag, line: '已启动引擎，首次运行需下载模型，请耐心等待…' })
  const code = await new Promise((resolve) => {
    let child
    try { child = spawn(engine.cmd, args, { windowsHide: true, env }) }
    catch (e) { it.note = e.message; return resolve(-1) }
    alignChildren.add(child)
    const finish = (c) => {
      // 收尾时把行缓冲里没有换行符的最后一段也吐出来，否则最后一行日志会丢
      const tailOut = decOut.flush()
      if (tailOut) { stdout += tailOut; noteChunk(false, tailOut) }
      const tailErr = decErr.flush()
      if (tailErr) noteChunk(true, tailErr)
      alignChildren.delete(child)
      resolve(c)
    }
    child.stdout.on('data', (d) => { const s = decOut.push(d); if (s) { stdout += s; noteChunk(false, s) } })
    child.stderr.on('data', (d) => noteChunk(true, decErr.push(d)))
    child.on('error', (e) => { it.note = e.message; finish(-1) })
    child.on('close', (c) => finish(c))
  })

  try {
    // 引擎返回码不可靠：它先把结果写进 --out，再 print 到 stdout；如果 stdout 的编码
    // 装不下歌词里的字符（韩文、日文假名等），print 抛异常会让返回码变成非 0，
    // 而 --out 其实已经写完整。这里以文件为准，返回码只当作附加信息记录。
    let json = ''
    try {
      if (fs.existsSync(outJson) && fs.statSync(outJson).size > 2) json = alignReadText(outJson)
    } catch (e) { json = '' }
    let lines = []
    if (json) {
      try { lines = alignParseLines(json) } catch (e) { lines = [] }
    }
    if (lines.length) {
      it.json = json
      // 空格位置直接从 JSON 的 line.text 还原（引擎 words 只含可见字符）
      const built = alignBuildLrc(lines, opts.enhanced)
      it.outLrc = header + built.text
      it.outSpaces = built.spaces
      it.outSpaceWarn = built.spaceWarn
      it.ok = true
      if (code !== 0) it.note = '结果已从输出文件恢复（引擎返回码 ' + code + '）'
    } else if (alignCancelled) {
      it.note = '已取消'
    } else {
      // 引擎失败时会把原因写在最后一行 stdout 的 JSON（notice 字段）里，退出码本身没信息量
      let notice = ''
      try { notice = (JSON.parse(stdout.trim().split('\n').pop()) || {}).notice || '' } catch (e) {}
      it.note = notice || ('引擎退出码 ' + code)
      if (stdout.trim()) alignSend('align:log', '[' + tag + '][stdout] ' + stdout.trim())
    }
  } finally {
    // 把合并缓冲里剩下的日志推完，并清掉定时器，避免窗口关了还在发 IPC
    if (logTimer) { clearTimeout(logTimer); logTimer = null }
    flushLog()
    try { if (fs.existsSync(outJson)) fs.rmSync(outJson, { force: true }) } catch (e) {}
  }
}

// 组装任务清单；返回 null 表示前置条件不满足（reason 已写明原因）
function alignBuildList(opts) {
  const list = [], noLrc = []
  if (opts.folder) {
    const audios = alignScanAudio(opts.folder, !!opts.recursive)
    if (!audios.length) return { error: '该文件夹内没有找到音频文件' }
    for (const a of audios) {
      const lrc = alignFindPairedLrc(a)
      if (!lrc) { noLrc.push(a); continue }
      list.push({ audio: a, lrc, ok: false, skipped: false, note: '', outLrc: '', json: '' })
    }
    if (!list.length) return { error: `扫描到 ${audios.length} 个音频，但没有找到同名 .lrc，无法对齐` }
    return { list, noLrc, batch: true }
  }
  // 多选文件：用户已手工挑好一批音频，只按同名 .lrc 配对，不再扫描目录
  if (Array.isArray(opts.files) && opts.files.length) {
    const seen = new Set()
    const audios = []
    for (const f of opts.files) {
      if (typeof f !== 'string' || !f) continue
      const key = f.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (!ALIGN_AUDIO_EXT.includes(path.extname(f).toLowerCase())) continue
      audios.push(f)
    }
    if (!audios.length) return { error: '选中的文件里没有可对齐的音频' }
    for (const a of audios) {
      const lrc = alignFindPairedLrc(a)
      if (!lrc) { noLrc.push(a); continue }
      list.push({ audio: a, lrc, ok: false, skipped: false, note: '', outLrc: '', json: '' })
    }
    if (!list.length) return { error: `选中 ${audios.length} 个音频，但没有找到同名 .lrc，无法对齐` }
    return { list, noLrc, batch: true }
  }
  if (!opts.audio) return { error: '请先选择音频、多个音频，或选择一个文件夹' }
  if (!opts.lrc) return { error: '必须选择原歌词文件（用于保留头部与逐字对齐）' }
  return { list: [{ audio: opts.audio, lrc: opts.lrc, ok: false, skipped: false, note: '', outLrc: '', json: '' }], noLrc, batch: false }
}

ipcMain.handle('align:status', () => {
  if (!IS_WIN) return { ok: true, ready: false, engine: null, busy: false, unsupported: true }
  const en = alignEngine()
  return { ok: true, ready: !!en, engine: en ? en.cmd : null, busy: alignBusy }
})

// 打开内置对齐窗口（已开着就唤到前台）
function openAlignWin(theme) {
  alignTheme = theme === 'light' ? 'light' : 'dark'
  if (alignWin && !alignWin.isDestroyed()) { alignWin.show(); alignWin.focus(); return alignWin }
  alignWin = new BrowserWindow({
    width: 980, height: 680, minWidth: 780, minHeight: 540,
    frame: false, show: false, backgroundColor: alignTheme === 'light' ? '#fbf4ea' : '#17120c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  })
  alignWin.loadFile(path.join(__dirname, 'app', 'align.html'))
  alignWin.once('ready-to-show', () => alignWin.show())
  alignWin.webContents.on('did-finish-load', () => {
    alignWin.webContents.send('align:theme', alignTheme)
    const en = alignEngine()
    alignWin.webContents.send('align:engine', { ready: !!en, engine: en ? en.cmd : null })
  })
  alignWin.on('closed', () => {
    alignWin = null
    // 关窗即视为放弃本次处理，顺手结束还在跑的引擎进程
    if (alignBusy) {
      alignCancelled = true
      for (const c of alignChildren) { try { c.kill() } catch (e) {} }
    }
  })
  return alignWin
}

ipcMain.handle('align:open', (_e, theme) => {
  if (!IS_WIN) return { ok: false, unsupported: true }
  openAlignWin(theme); return { ok: true }
})

ipcMain.handle('align:pick', (_e, kind, recursive) => alignPick(kind, recursive))

ipcMain.handle('align:run', async (_e, opts) => {
  if (alignBusy) return { ok: false, message: '对齐进行中，请稍候' }
  const engine = alignEngine()
  if (!engine) return { ok: false, message: '未找到对齐引擎，请先下载 DLC' }
  const built = alignBuildList(opts || {})
  if (built.error) return { ok: false, message: built.error }

  const list = built.list
  alignBusy = true
  alignCancelled = false
  alignResults = list
  alignSend('align:start', { total: list.length, batch: built.batch })

  const total = list.length
  const maxPar = opts.parallel ? Math.max(2, Math.min(4, Math.round((os.cpus().length || 4) / 2))) : 1
  let done = 0
  const queue = list.slice()
  try {
    alignSend('align:progress', { done: 0, total, status: '正在处理…' })
    const workers = new Array(Math.max(1, Math.min(maxPar, total))).fill(0).map(async () => {
      while (queue.length && !alignCancelled) {
        const it = queue.shift()
        alignSend('align:progress', { done, total, status: `正在处理 ${done + 1}/${total}：${path.basename(it.audio)}` })
        await alignRunOne(it, engine, {
          language: opts.language,
          enhanced: opts.format !== '简单(逐行)',
          strength: opts.strength
        })
        done++
        alignSend('align:progress', { done, total, status: `已完成 ${done}/${total}` })
      }
    })
    await Promise.all(workers)
  } catch (e) {
    return { ok: false, message: String(e && e.message || e) }
  } finally {
    alignBusy = false
  }

  const ok = list.filter(i => i.ok).length
  const skip = list.filter(i => i.skipped).length
  const fail = list.length - ok - skip
  const summary = {
    total: list.length, ok, skip, fail, cancelled: alignCancelled,
    items: list.map(i => ({
      name: path.basename(i.audio),
      audio: i.audio,
      status: i.ok ? 'ok' : (i.skipped ? 'skip' : 'fail'),
      note: i.note
    })),
    noLrc: built.noLrc.map(p => path.basename(p)),
    // 单文件模式仍把引擎原始 JSON 回显，保持与原 GUI 一致的使用习惯
    json: (!built.batch && list.length === 1 && list[0].ok) ? list[0].json : ''
  }
  const text = alignCancelled ? '已取消' : `完成：成功 ${ok}，跳过 ${skip}，失败 ${fail}`
  alignSend('align:finish', { summary, status: text })
  return { ok: true, cancelled: alignCancelled, summary, status: text }
})

ipcMain.handle('align:cancel', () => {
  if (!alignBusy) return { ok: false, message: '当前没有正在进行的对齐' }
  alignCancelled = true
  for (const c of alignChildren) { try { c.kill() } catch (e) {} }
  return { ok: true }
})

// 保存对齐结果：单文件另存为 / 批量覆盖原文件 / 批量输出到文件夹
ipcMain.handle('align:save', async (_e, mode) => {
  const done = alignResults.filter(i => i.ok)
  if (!done.length) {
    return { ok: false, message: alignResults.some(i => i.skipped) ? '全部文件已是导出后的格式，无需保存' : '当前没有可保存的对齐结果' }
  }
  const parent = (alignWin && !alignWin.isDestroyed()) ? alignWin : win
  // 统一以 UTF-8（无 BOM）写出：主程序读取时优先按 UTF-8 解码，中文不会乱码
  if (mode === 'saveas') {
    const r = await dialog.showSaveDialog(parent, {
      title: '保存为 LRC',
      defaultPath: path.basename(done[0].audio).replace(/\.[^.]+$/, '') + '.lrc',
      filters: [{ name: 'LRC 歌词', extensions: ['lrc'] }]
    })
    if (r.canceled || !r.filePath) return { ok: false, cancelled: true }
    try { fs.writeFileSync(r.filePath, done[0].outLrc, 'utf8') }
    catch (e) { return { ok: false, message: String(e.message || e) } }
    return { ok: true, message: '已保存：' + r.filePath }
  }
  if (mode === 'overwrite') {
    let n = 0
    for (const it of done) { try { fs.writeFileSync(it.lrc, it.outLrc, 'utf8'); n++ } catch (e) {} }
    return { ok: true, message: `已覆盖 ${n}/${done.length} 个原歌词文件` }
  }
  const r = await dialog.showOpenDialog(parent, { title: '选择输出文件夹', properties: ['openDirectory', 'createDirectory'] })
  if (r.canceled || !r.filePaths.length) return { ok: false, cancelled: true }
  const dir = r.filePaths[0]
  let n = 0
  for (const it of done) {
    const name = path.basename(it.audio).replace(/\.[^.]+$/, '') + '.lrc'
    try { fs.writeFileSync(path.join(dir, name), it.outLrc, 'utf8'); n++ } catch (e) {}
  }
  return { ok: true, message: `已输出 ${n}/${done.length} 个歌词到 ${dir}` }
})