// 强制对齐窗口 — 界面逻辑移植自 DLC 里的 C# GUI，引擎仍用 DLC 的 align_engine.exe
const $ = (s) => document.querySelector(s)
const S = { audio: '', lrc: '', folder: '', files: [], running: false, batch: false, total: 0, okCount: 0 }

/* —— 窗口按钮 —— */
$('#wc-min').addEventListener('click', () => window.sylph.windowControl('minimize'))
$('#wc-close').addEventListener('click', () => window.sylph.windowControl('close'))

/* —— 主题 / 引擎状态 —— */
window.sylph.onAlignTheme((t) => document.documentElement.setAttribute('data-theme', t === 'light' ? 'light' : 'dark'))
window.sylph.onAlignEngine((s) => {
  if (!s || !s.ready) setStatus('未找到对齐引擎，请先在设置里下载 DLC')
})

function setStatus(t) { $('#status').textContent = t }
function setTick(t) { $('#tick').textContent = t || '' }
function setPath(el, p, empty) {
  el.textContent = p || empty
  el.classList.toggle('set', !!p)
  el.title = p || ''
}

/* —— 选择文件 / 文件夹 —— */
// 三种输入方式互斥：选了多选文件就清掉单文件与文件夹，反之亦然，避免「看着是用 A，实际跑的是 B」
function clearFiles() {
  S.files = []
  setPath($('#path-files'), '', '未选择文件')
  $('#files-sum').textContent = ''
  $('#files-sum-row').style.display = 'none'
  $('#files-list').innerHTML = ''
}
function renderFiles(r) {
  const miss = r.count - r.paired
  setPath($('#path-files'), `${r.count} 个音频`, '未选择文件')
  $('#files-sum').textContent = miss
    ? `已选 ${r.count} 个，${r.paired} 个已配对，${miss} 个缺同名 .lrc（将被跳过）`
    : `已选 ${r.count} 个，全部已配对同名 .lrc`
  $('#files-sum-row').style.display = 'flex'
  const list = $('#files-list')
  list.innerHTML = ''
  for (const it of r.items) {
    const row = document.createElement('div')
    row.className = 'fl-item'
    const name = document.createElement('span')
    name.className = 'fl-name'
    name.textContent = it.name
    name.title = it.audio
    const tag = document.createElement('span')
    tag.className = 'fl-tag ' + (it.lrc ? 'ok' : 'miss')
    tag.textContent = it.lrc ? '已配对' : '缺歌词'
    row.appendChild(name)
    row.appendChild(tag)
    list.appendChild(row)
  }
}
$('#pick-files').addEventListener('click', async () => {
  const r = await window.sylph.alignPick('files')
  if (!r.ok) { if (r.message) setStatus(r.message); return }
  S.audio = ''; S.lrc = ''; S.folder = ''
  S.files = r.paths.slice()
  setPath($('#path-audio'), '', '未选择音频')
  setPath($('#path-lrc'), '', '未选择歌词')
  setPath($('#path-folder'), '', '未选择文件夹')
  renderFiles(r)
  setStatus(`已选择 ${r.count} 个音频，其中 ${r.paired} 个有同名歌词`)
})
$('#files-clear').addEventListener('click', () => { clearFiles(); setStatus('已清空多选文件') })
$('#pick-audio').addEventListener('click', async () => {
  const r = await window.sylph.alignPick('audio')
  if (!r.ok) return
  S.audio = r.path; S.folder = ''
  clearFiles()
  setPath($('#path-audio'), S.audio, '未选择音频')
  setPath($('#path-folder'), '', '未选择文件夹')
  setStatus('已选择音频')
})
$('#pick-lrc').addEventListener('click', async () => {
  const r = await window.sylph.alignPick('lrc')
  if (!r.ok) return
  S.lrc = r.path; S.folder = ''
  clearFiles()
  setPath($('#path-lrc'), S.lrc, '未选择歌词')
  setPath($('#path-folder'), '', '未选择文件夹')
  setStatus('已选择歌词')
})
$('#pick-folder').addEventListener('click', async () => {
  const r = await window.sylph.alignPick('folder', $('#opt-recursive').checked)
  if (!r.ok) return
  S.folder = r.dir; S.audio = ''; S.lrc = ''
  clearFiles()
  setPath($('#path-audio'), '', '未选择音频')
  setPath($('#path-lrc'), '', '未选择歌词')
  setPath($('#path-folder'), S.folder, '未选择文件夹')
  setStatus(`已选择文件夹：扫描到 ${r.count} 个音频，其中 ${r.paired} 个有同名歌词`)
})

/* —— 进度 —— */
function resetProgress(batch) {
  $('#bar-wrap').classList.toggle('indet', !batch)
  $('#bar-inner').style.width = batch ? '0%' : ''
}
window.sylph.onAlignStart((s) => {
  S.running = true; S.batch = !!s.batch; S.total = s.total || 1
  $('#run').disabled = true; $('#cancel').disabled = false; $('#save').disabled = true
  $('#result').textContent = '对齐进行中…'
  setTick('')
  resetProgress(S.batch)
})
window.sylph.onAlignProgress((p) => {
  if (!p) return
  if (p.status) setStatus(p.status)
  if (S.batch) {
    const pct = S.total > 0 ? Math.round((p.done || 0) * 100 / S.total) : 0
    $('#bar-inner').style.width = pct + '%'
  }
})
window.sylph.onAlignTick((t) => { if (t && t.file) setTick(t.file + ' · ' + t.line) })
window.sylph.onAlignLog((line) => {
  const el = $('#log')
  el.textContent += line.endsWith('\n') ? line : line + '\n'
  // tqdm 会不停刷进度，日志只保留最近一段，避免无限增长拖慢窗口
  if (el.textContent.length > 200000) el.textContent = el.textContent.slice(-100000)
  el.scrollTop = el.scrollHeight
})
window.sylph.onAlignFinish((s) => {
  S.running = false
  $('#run').disabled = false; $('#cancel').disabled = true
  $('#bar-wrap').classList.remove('indet')
  $('#bar-inner').style.width = '100%'
  setTick('')
  const sum = s.summary || {}
  S.okCount = sum.ok || 0
  $('#save').disabled = S.okCount === 0
  setStatus(s.status || '')
  renderResult(sum)
})

function renderResult(sum) {
  const lines = []
  if (!S.batch && sum.json) {
    // 单文件：保持与原 GUI 一致，回显引擎原始 JSON
    try { lines.push(JSON.stringify(JSON.parse(sum.json), null, 2)) } catch (e) { lines.push(sum.json) }
  } else {
    lines.push(`[结果] 共 ${sum.total || 0} 个任务 —— 成功 ${sum.ok || 0}，跳过 ${sum.skip || 0}，失败 ${sum.fail || 0}`)
    for (const it of (sum.items || [])) {
      const tag = it.status === 'ok' ? '[完成]' : (it.status === 'skip' ? '[跳过]' : '[失败]')
      lines.push(`${tag} ${it.name}${it.note ? ' —— ' + it.note : ''}`)
    }
    if ((sum.noLrc || []).length) {
      lines.push('')
      lines.push(`[跳过] 以下 ${sum.noLrc.length} 个音频没有同名 .lrc，未处理：`)
      for (const n of sum.noLrc) lines.push('    ' + n)
    }
  }
  $('#result').textContent = lines.join('\n')
}

/* —— 开始 / 取消 / 保存 —— */
$('#run').addEventListener('click', async () => {
  if (S.running) return
  if (!S.folder && !S.files.length && (!S.audio || !S.lrc)) {
    setStatus(S.audio ? '必须选择原歌词文件（用于保留头部与逐字对齐）' : '请先选择音频、多个音频，或选择一个文件夹')
    return
  }
  $('#log').textContent = ''
  await alignRun()
})

async function alignRun() {
  const r = await window.sylph.alignRun({
    audio: S.audio,
    lrc: S.lrc,
    folder: S.folder,
    files: S.files,
    recursive: $('#opt-recursive').checked,
    parallel: $('#opt-parallel').checked,
    debug: $('#opt-debug').checked,
    language: $('#opt-lang').value,
    format: $('#opt-format').value,
    strength: parseFloat($('#opt-strength').value) || 0.9
  })
  if (!r.ok) {
    $('#run').disabled = false; $('#cancel').disabled = true
    $('#bar-wrap').classList.remove('indet')
    setStatus(r.message || '对齐失败')
    $('#result').textContent = r.message || '对齐失败'
  }
}

$('#cancel').addEventListener('click', async () => {
  $('#cancel').disabled = true
  const r = await window.sylph.alignCancel()
  if (!r.ok) { $('#cancel').disabled = false; setStatus(r.message || '取消失败') }
  else setStatus('正在取消…')
})

// 调试日志区显隐
$('#opt-debug').addEventListener('change', () => {
  $('#log-card').classList.toggle('show', $('#opt-debug').checked)
})

// 匹配强度滑块实时回显
$('#opt-strength').addEventListener('input', () => {
  $('#strength-val').textContent = parseFloat($('#opt-strength').value).toFixed(2)
})

$('#save').addEventListener('click', async () => {
  // 单文件走「另存为」；批量先问保存去向
  if (!S.batch) return doSave('saveas')
  $('#save-dlg-text').textContent = `共 ${S.okCount} 个文件对齐完成，保存到哪里？`
  $('#save-dlg').showModal()
})
$('#sv-overwrite').addEventListener('click', () => { $('#save-dlg').close(); doSave('overwrite') })
$('#sv-folder').addEventListener('click', () => { $('#save-dlg').close(); doSave('folder') })
$('#sv-cancel').addEventListener('click', () => $('#save-dlg').close())

async function doSave(mode) {
  const r = await window.sylph.alignSave(mode)
  if (r.cancelled) return
  setStatus(r.ok ? r.message : (r.message || '保存失败'))
}

// 恢复上次选择（引擎状态与主题由主进程推送）
;(async () => {
  try {
    const st = await window.sylph.alignStatus()
    if (st && !st.ready) setStatus('未找到对齐引擎，请先在设置里下载 DLC')
  } catch (e) {}
})()

/* ============================================================
   工具：JSON 转逐字 LRC / 批量恢复空格
   ============================================================ */
let convertedLrc = ''
let alignedPaths = []
let origPaths = []

$('#json-convert').addEventListener('click', async () => {
  const raw = $('#json-input').value.trim()
  if (!raw) { setStatus('请先粘贴 JSON'); return }
  const r = await window.sylph.alignJsonToLrc(raw)
  if (!r || !r.ok) {
    convertedLrc = ''
    $('#json-save').disabled = true
    setStatus((r && r.message) || '转换失败')
    return
  }
  convertedLrc = r.lrc
  $('#result').textContent = r.lrc
  $('#json-save').disabled = false
  const spaceCount = (r.lrc.match(/<sylphlrc:space>/g) || []).length
  const lineCount = r.lrc.split('\n').filter(l => l.trim()).length
  setStatus('转换完成：' + lineCount + ' 行，' + spaceCount + ' 个空格标记')
})

$('#json-save').addEventListener('click', async () => {
  if (!convertedLrc) return
  const r = await window.sylph.alignSaveLrc({ content: convertedLrc, defaultName: 'lyrics.lrc' })
  if (!r || r.canceled) return
  setStatus(r.ok ? ('已保存到 ' + r.path) : ((r && r.message) || '保存失败'))
})

$('#pick-aligned').addEventListener('click', async () => {
  const list = await window.sylph.alignPickLrc()
  if (!Array.isArray(list) || !list.length) return
  alignedPaths = list
  setPath($('#path-aligned'), list.length === 1 ? list[0] : ('已选择 ' + list.length + ' 个文件'), '未选择对齐后的 LRC')
  setStatus('已选择 ' + list.length + ' 个对齐后的 LRC')
})

$('#pick-orig').addEventListener('click', async () => {
  const list = await window.sylph.alignPickLrc()
  if (!Array.isArray(list) || !list.length) return
  origPaths = list
  setPath($('#path-orig'), list.length === 1 ? list[0] : ('已选择 ' + list.length + ' 个文件'), '未选择原 LRC')
  setStatus('已选择 ' + list.length + ' 个原 LRC')
})

$('#restore-run').addEventListener('click', async () => {
  if (!alignedPaths.length || !origPaths.length) {
    setStatus('请先选择「对齐后的 LRC」与「原 LRC」')
    return
  }
  setStatus('正在恢复空格…')
  const r = await window.sylph.alignRestoreSpaces({ aligned: alignedPaths, orig: origPaths })
  if (!r || !r.ok) {
    setStatus((r && r.message) || '恢复失败')
    return
  }
  const lines = r.results.map(x =>
    (x.ok ? '✓ ' : '✗ ') + x.file + ' — ' + x.message + (x.enc ? '（编码 ' + x.enc + '）' : ''))
  $('#result').textContent = lines.join('\n')
  const okCount = r.results.filter(x => x.ok).length
  setStatus('完成：' + okCount + '/' + r.results.length + ' 个文件已处理')
})