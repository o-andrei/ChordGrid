// End-to-end smoke test driven from the main process.
//   CHORDGRID_DEVSCRIPT=scripts/smoke.js CHORDGRID_SMOKE_FILE=song.mp3 CHORDGRID_SMOKE_OUT=/tmp/out npx electron .
// Opens the file, waits for analysis, plays a few seconds, selects two bars,
// exercises the view toggles and writes screenshots + a report to SMOKE_OUT.
module.exports = async function smoke(win, { app, fs, path }) {
  const file = process.env.CHORDGRID_SMOKE_FILE;
  const out = process.env.CHORDGRID_SMOKE_OUT || app.getPath('temp');
  fs.mkdirSync(out, { recursive: true });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, name + '.png'), img.toPNG());
  };
  const report = { file, steps: [] };
  const step = (s, data) => { report.steps.push({ s, data }); console.log('[smoke]', s, data ?? ''); };
  const errors = [];
  win.webContents.on('console-message', (e) => {
    const { level, message } = e;
    if (level === 'error' || level === 3) errors.push(message);
  });

  try {
    await wait(500);
    await shot('0-empty');
    const bytes = fs.readFileSync(file);
    // pass bytes via base64 to avoid a giant JSON array
    const b64 = bytes.toString('base64');
    await js(`(() => { const s = atob(${JSON.stringify(b64)}); const u = new Uint8Array(s.length); for (let i=0;i<s.length;i++) u[i]=s.charCodeAt(i); window.__chordgrid.openBytes(${JSON.stringify(path.basename(file))}, u.buffer); })()`);
    step('opened');
    const t0 = Date.now();
    while (Date.now() - t0 < 180000) {
      const done = await js('!!window.__chordgrid.state.model');
      if (done) break;
      const err = await js(`document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`);
      if (err) throw new Error('toast: ' + err);
      await wait(500);
    }
    const summary = await js(`(() => { const s = window.__chordgrid.state; const a = s.analysis;
      return { bpm: a.bpm, meter: a.beatsPerBar, chords: a.chords.length, beats: s.model.n,
        key: document.getElementById('keyName').textContent, cells: document.querySelectorAll('.cell[data-i]').length }; })()`);
    step('analysed', { ...summary, seconds: (Date.now() - t0) / 1000 });
    await shot('1-loaded');

    await js(`window.__chordgrid.player.seek(30)`);
    await js(`document.getElementById('btnPlay').click()`);
    await wait(3500);
    const playing = await js(`({ t: window.__chordgrid.player.time, cur: window.__chordgrid.state.cur,
      now: document.getElementById('nowChord').textContent, curCell: !!document.querySelector('.cell.cur') })`);
    step('playing', playing);
    await shot('2-playing');
    await js(`document.getElementById('btnPlay').click()`);

    // select bars by synthesising pointer events on two cells
    await js(`(() => { const c = [...document.querySelectorAll('.cell[data-i]')]; const a = c[16], b = c[23];
      const r1 = a.getBoundingClientRect(), r2 = b.getBoundingClientRect();
      const ev = (t, el, r) => el.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: r.left + 5, clientY: r.top + 5, pointerId: 1, button: 0 }));
      a.scrollIntoView(); })()`);
    await wait(200);
    await js(`(() => { const g = document.getElementById('grid'); const c = [...document.querySelectorAll('.cell[data-i]')];
      const a = c[16], b = c[23]; const r1 = a.getBoundingClientRect(), r2 = b.getBoundingClientRect();
      a.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r1.left + 5, clientY: r1.top + 5, pointerId: 1, button: 0 }));
      g.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r2.left + 5, clientY: r2.top + 5, pointerId: 1 }));
      g.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: r2.left + 5, clientY: r2.top + 5, pointerId: 1 })); })()`);
    const sel = await js(`({ sel: window.__chordgrid.state.sel, info: document.getElementById('selInfo').textContent })`);
    step('selected', sel);
    await js(`document.querySelector('#segView [data-v=both]').click(); document.getElementById('chkVoicings').click()`);
    await wait(300);
    await shot('3-both-voicings');
    // wait for the background bass separation, then check the bass view plays the stem
    const tb = Date.now();
    while (Date.now() - tb < 120000 && !(await js('!!window.__chordgrid.player.bass'))) await wait(500);
    step('bass stem', { seconds: (Date.now() - tb) / 1000, notes: await js('(window.__chordgrid.state.bassLine||[]).length') });
    await js(`document.querySelector('#segView [data-v=bass]').click()`);
    await js(`window.__chordgrid.player.seek(31); document.getElementById('btnPlay').click()`);
    await wait(2500);
    step('bass playing', await js(`({ stem: window.__chordgrid.player.stem, usingStem: window.__chordgrid.player.buffer === window.__chordgrid.player.bass,
      lit: document.querySelectorAll('.lane .bn.on').length, lanes: document.querySelectorAll('.lane .bn').length,
      now: document.getElementById('nowChord').textContent })`));
    await shot('4-bass');
    await js(`document.querySelector('#segLayout [data-v=roll]').click()`);
    await wait(1500);
    await shot('4b-bass-roll');
    await js(`document.querySelector('#segView [data-v=chords]').click()`);
    await wait(1500);
    step('roll chords', await js(`({ stem: window.__chordgrid.player.stem })`));
    await shot('4c-chords-roll');
    await js(`document.getElementById('btnPlay').click(); document.querySelector('#segLayout [data-v=grid]').click()`);
    await js(`document.getElementById('btnExport').click()`);
    await wait(300);
    await shot('5-export');
    await js(`document.querySelector('#expDialog [data-close]').click(); document.getElementById('btnRecord').click()`);
    await wait(1200);
    await shot('6-record');
  } catch (e) {
    step('FAILED', String(e.stack || e));
    await shot('fail').catch(() => {});
  }
  report.consoleErrors = errors;
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  app.quit();
};
