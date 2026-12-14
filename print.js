/*
 * Impresión de etiquetas por Bluetooth LE (T50M Pro).
 * Protocolo portado de https://github.com/khromov/supvan-katasymbol-printer-web-ui (MIT),
 * a su vez basado en la app Android de Katasymbol. Ver LICENSE-supvan-web-ui.
 */
(function () {
  'use strict';
  const sleep = (ms, signal) => new Promise((res, rej) => {
    if (signal && signal.aborted) return rej(new Error('Cancelado'));
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('Cancelado')); }, { once: true });
  });

  // ---------- Mapa de bits ----------
  function rotate(g, deg) {
    const h = g.rows, w = g.cols, d = g.data;
    if (deg === 90) {
      const o = new Uint8Array(w * h);
      for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) o[i * h + j] = d[(h - j - 1) * w + i];
      return { rows: w, cols: h, data: o };
    }
    if (deg === -90) {
      const o = new Uint8Array(w * h);
      for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) o[i * h + j] = d[j * w + (w - i - 1)];
      return { rows: w, cols: h, data: o };
    }
    return g;
  }
  function cropRowsCentered(g, max) {
    if (g.rows <= max) return g;
    const off = Math.floor((g.rows - max) / 2);
    return { rows: max, cols: g.cols, data: g.data.slice(off * g.cols, (off + max) * g.cols) };
  }
  function packColumns(g) {
    const bpc = Math.ceil(g.rows / 8);
    const bytes = new Uint8Array(bpc * g.cols);
    for (let c = 0; c < g.cols; c++) for (let r = 0; r < g.rows; r++) if (g.data[r * g.cols + c]) bytes[c * bpc + (r >> 3)] |= 1 << (r & 7);
    return { bytes, bytesPerColumn: bpc };
  }
  function rgbaToBitmap(rgba, width, height, th) {
    th = th || 180;
    const data = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      if (rgba[i * 4 + 3] <= th) continue;
      const gray = rgba[i * 4] * 0.3 + rgba[i * 4 + 1] * 0.59 + rgba[i * 4 + 2] * 0.11;
      if (gray < th) data[i] = 1;
    }
    return { width, height, data };
  }

  // ---------- Buffers T50/T80 ----------
  const BUF_LENGTH = 4096;
  const CMD = { BUF_FULL: 0x10, INQUIRY_STA: 0x11, CHECK_DEVICE: 0x12, START_PRINT: 0x13, STOP_PRINT: 0x14, RETURN_MAT: 0x30, NEXTFRM_BULK: 0x5c };
  const compress = (buf) => Uint8Array.from(window.LZMA.compress(buf, 9), (b) => b & 0xff);

  function buildBuffers(bmp, label, o) {
    let g = { rows: bmp.height, cols: bmp.width, data: bmp.data };
    g = rotate(g, -90);
    if (label.paperDirection === 0) g = rotate(g, 90);
    g = cropRowsCentered(g, o.headDots);
    const { bytes, bytesPerColumn } = packColumns(g);
    const columns = g.cols;
    const maxCols = Math.floor((BUF_LENGTH - 22) / bytesPerColumn);
    const count = Math.ceil(columns / maxCols);
    const buffers = [];
    for (let i = 0; i < count; i++) {
      const last = i === count - 1;
      const cols = last ? columns - maxCols * i : maxCols;
      const buf = new Uint8Array(BUF_LENGTH);
      let b0 = 0;
      if (i === 0) b0 |= 0x02;
      if (last) b0 |= 0x04;
      if (last && o.printEnd) b0 |= 0x08;
      buf[2] = b0 & 0x0f;
      buf[3] = ((label.paperType << 6) | (o.density << 2)) & 0xff;
      buf[4] = cols & 0xff; buf[5] = (cols >> 8) & 0xff;
      buf[6] = bytesPerColumn & 0xff;
      buf[8] = 1; buf[10] = 1;
      buf.set(bytes.subarray(maxCols * i * bytesPerColumn, (maxCols * i + cols) * bytesPerColumn), 14);
      const len = cols * bytesPerColumn + 14;
      let sum = 0;
      for (let j = 2; j < 14; j++) sum += buf[j];
      for (let k = 0; k < Math.floor(len / 256); k++) sum += buf[(k + 1) * 256 - 1];
      buf[0] = sum & 0xff; buf[1] = (sum >> 8) & 0xff;
      buffers.push(buf);
    }
    return { buffers, columns, bytesPerColumn };
  }
  const concat = (bufs) => { const a = new Uint8Array(BUF_LENGTH * bufs.length); bufs.forEach((b, i) => a.set(b, i * BUF_LENGTH)); return a; };
  function chunkPage(buffers, maxBuffers) {
    maxBuffers = maxBuffers || 8;
    const chunks = []; let firstN = 0;
    for (let i = 0; i < buffers.length;) {
      let n = Math.min(maxBuffers, buffers.length - i);
      let stream = compress(concat(buffers.slice(i, i + n)));
      while (stream.length > BUF_LENGTH && n > 1) { n--; stream = compress(concat(buffers.slice(i, i + n))); }
      if (!chunks.length) firstN = n;
      chunks.push(stream); i += n;
    }
    return { chunks, speed: firstN >= buffers.length ? 51 : firstN * 6 + 3 };
  }

  // ---------- Marcos 7E 5A ----------
  const sum16 = (b, f, t) => { let s = 0; for (let i = f; i < t; i++) s += b[i]; return s & 0xffff; };
  function commandFrame(cmd, a, b) {
    a = a || 0; b = b || 0;
    const f = new Uint8Array(16);
    f.set([0x7e, 0x5a, 0x0c, 0x00, 0x10, 0x01, 0xaa, cmd & 0xff, 0, 0, 0x00, 0x01, a & 0xff, (a >> 8) & 0xff, b & 0xff, (b >> 8) & 0xff]);
    const s = sum16(f, 10, 16); f[8] = s & 0xff; f[9] = s >> 8;
    return f;
  }
  function dataFrames(stream) {
    const count = Math.ceil(stream.length / 500), frames = [];
    for (let i = 0; i < count; i++) {
      const f = new Uint8Array(512);
      f.set([0x7e, 0x5a, 0xfc, 0x01, 0x10, 0x02, 0xaa, 0xbb]);
      f[10] = i & 0xff; f[11] = count & 0xff;
      f.set(stream.subarray(i * 500, Math.min(stream.length, (i + 1) * 500)), 12);
      const s = sum16(f, 10, 512); f[8] = s & 0xff; f[9] = s >> 8;
      frames.push(f);
    }
    return frames;
  }
  function parseStatus(frame) {
    const b = frame.subarray(14, 22);
    const errors = [];
    if (b[1] & 0x08) errors.push('El cabezal está muy caliente');
    else if (b[2] & 0x08) errors.push('La tapa de etiquetas está abierta');
    else if (b[0] & 0x10) errors.push('El rollo de etiquetas no está bien instalado');
    else if (b[0] & 0x20) errors.push('Revise las etiquetas restantes');
    else if (b[0] & 0x02) errors.push('No se detecta etiqueta');
    else if (b[0] & 0x08) errors.push('Etiqueta no reconocida');
    else if (b[0] & 0x04) errors.push('Se acabaron las etiquetas');
    return { bufferFull: !!(b[0] & 1), busy: !!(b[1] & 4), printing: !!(b[2] & 0x40), pagesPrinted: b[4] | (b[5] << 8), errors, lowBattery: !!(b[0] & 0x40) };
  }

  // ---------- Transporte BLE ----------
  const SERVICE = '0000e0ff-3c17-d293-8e48-14fe2e4da212';
  const WRITE = '0000ffe9-0000-1000-8000-00805f9b34fb';
  const NOTIFY = '0000ffe1-0000-1000-8000-00805f9b34fb';

  class Printer {
    constructor(device, wc, nc) {
      this.device = device; this.wc = wc; this.nc = nc;
      this.pending = new Uint8Array(0); this.frames = []; this.wake = null; this.queue = Promise.resolve();
      this.log = () => {};
      nc.addEventListener('characteristicvaluechanged', (e) => {
        const v = e.target.value; if (!v) return;
        this.receive(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
      });
    }
    static async request() {
      if (!navigator.bluetooth) throw new Error('Este navegador no permite Bluetooth. Use Chrome en Android.');
      return navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'T0' }], optionalServices: [SERVICE] });
    }
    static async open(device) {
      const server = await device.gatt.connect();
      const svc = await server.getPrimaryService(SERVICE);
      const wc = await svc.getCharacteristic(WRITE), nc = await svc.getCharacteristic(NOTIFY);
      await nc.startNotifications();
      const p = new Printer(device, wc, nc);
      await p.handshake();
      return p;
    }
    get connected() { return !!(this.device.gatt && this.device.gatt.connected); }
    disconnect() { try { this.device.gatt.disconnect(); } catch (e) {} }
    receive(chunk) {
      const buf = new Uint8Array(this.pending.length + chunk.length);
      buf.set(this.pending); buf.set(chunk, this.pending.length);
      let i = 0;
      for (;;) {
        while (i + 1 < buf.length && !(buf[i] === 0x7e && buf[i + 1] === 0x5a)) i++;
        if (i + 4 > buf.length) break;
        const total = (buf[i + 2] | (buf[i + 3] << 8)) + 4;
        if (total < 8 || total > 2048) { i++; continue; }
        if (i + total > buf.length) break;
        this.frames.push(buf.slice(i, i + total)); i += total;
      }
      this.pending = buf.slice(i);
      if (this.wake) this.wake();
    }
    clear() { this.frames = []; this.pending = new Uint8Array(0); }
    async write(data) {
      for (let o = 0; o < data.length; o += 128) {
        const piece = data.slice(o, o + 128);
        if (this.wc.properties.write) await this.wc.writeValueWithResponse(piece);
        else await this.wc.writeValueWithoutResponse(piece);
      }
    }
    idle(ms) {
      return new Promise((res) => {
        const done = () => { clearTimeout(t); res(); };
        const t = setTimeout(done, ms); this.wake = done;
      }).then(() => { this.wake = null; });
    }
    async next(match, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        while (this.frames.length) { const f = this.frames.shift(); if (match(f)) return f; }
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await this.idle(left);
      }
    }
    serialize(run) { const p = this.queue.then(run, run); this.queue = p.catch(() => {}); return p; }
    command(cmd, a, b, timeoutMs, retry) {
      timeoutMs = timeoutMs || 4000; if (retry === undefined) retry = true;
      return this.serialize(async () => {
        for (let k = 0; k < (retry ? 2 : 1); k++) {
          this.clear();
          await this.write(commandFrame(cmd, a, b));
          await sleep(10);
          const r = await this.next((f) => f[7] === cmd, timeoutMs);
          if (r) return r;
        }
        throw new Error('La impresora no responde por Bluetooth');
      });
    }
    sendChunk(stream, signal) {
      return this.serialize(async () => {
        const frames = dataFrames(stream);
        this.clear();
        await this.write(commandFrame(CMD.NEXTFRM_BULK, 512, frames.length));
        await sleep(10);
        await this.next((f) => f[7] === CMD.NEXTFRM_BULK, 4000);
        for (const f of frames) {
          if (signal && signal.aborted) throw new Error('Cancelado');
          this.clear();
          for (let o = 0; o < f.length; o += 128) { await this.write(f.subarray(o, o + 128)); await sleep(10); }
        }
      });
    }
    async status() { return parseStatus(await this.command(CMD.INQUIRY_STA)); }
    async handshake() {
      let last;
      for (let i = 0; i < 6; i++) {
        try { return parseStatus(await this.command(CMD.INQUIRY_STA, 0, 0, 1500, false)); }
        catch (e) { last = e; await sleep(300); }
      }
      throw last;
    }
    async deviceName() {
      const f = await this.command(0x16);
      const len = Math.max(0, (f[2] | (f[3] << 8)) - 18);
      return String.fromCharCode.apply(null, Array.from(f.subarray(22, 22 + len)).filter((c) => c >= 0x20 && c < 0x7f));
    }
    /** Lee el tipo de rollo que reporta la impresora (para paperType). */
    async media() {
      try {
        const f = await this.command(CMD.RETURN_MAT, 0, 0, 3000, false);
        const at = (o) => f[o + 21] || 0;
        return { paperType: at(18), lengthMm: at(19), widthMm: at(20) };
      } catch (e) { return null; }
    }
    checkPrintable(s) { if (s.errors.length) throw new Error(s.errors[0]); }
    /** pages: [{width,height,data}] a 8 puntos/mm. */
    async print(pages, opts) {
      opts = opts || {};
      const label = { paperDirection: 1, paperType: opts.paperType == null ? 1 : opts.paperType };
      const density = Math.min(15, Math.max(0, opts.density == null ? 8 : opts.density));
      const signal = opts.signal, report = opts.onProgress || (() => {});
      report('Preparando…', 0, pages.length);
      const seq = pages.map((p, i) => chunkPage(buildBuffers(p, label, { density, headDots: 384, printEnd: i === pages.length - 1 }).buffers));
      report('Comprobando impresora…', 0, pages.length);
      await this.command(CMD.CHECK_DEVICE);
      let s;
      for (let t = 0; ; t++) {
        await sleep(100, signal); s = await this.status();
        if (s.printing) throw new Error('La impresora ya está imprimiendo, intente de nuevo en unos segundos');
        if (!s.busy) break;
        if (t >= 60) throw new Error('La impresora sigue ocupada');
      }
      this.checkPrintable(s);
      await this.command(CMD.START_PRINT, 0);
      try {
        for (let t = 0; ; t++) {
          await sleep(100, signal); s = await this.status(); this.checkPrintable(s);
          if (s.printing) break;
          if (t >= 60) throw new Error('La impresora no inició la impresión');
        }
        for (let p = 0; p < seq.length; p++) {
          report('Enviando etiqueta ' + (p + 1) + ' de ' + seq.length, p + 1, seq.length);
          for (const chunk of seq[p].chunks) {
            for (;;) {
              s = await this.status(); this.checkPrintable(s);
              if (!s.printing && !s.busy && !s.lowBattery) throw new Error('La impresión se detuvo en el equipo');
              if (!s.bufferFull) break;
              await sleep(20, signal);
            }
            await this.sendChunk(chunk, signal);
            await sleep(20, signal);
            await this.command(CMD.BUF_FULL, chunk.length, seq[p].speed);
          }
        }
        report('Imprimiendo…', pages.length, pages.length);
        for (let t = 0; t < 1200; t++) {
          await sleep(100, signal); s = await this.status(); this.checkPrintable(s);
          report('Imprimiendo… ' + Math.min(pages.length, s.pagesPrinted + 1) + ' de ' + pages.length, Math.min(pages.length, s.pagesPrinted + 1), pages.length);
          if (!s.printing && !s.busy) break;
        }
        report('Listo', pages.length, pages.length);
      } catch (e) {
        try { const st = await this.status(); if (st.printing) await this.command(CMD.STOP_PRINT); } catch (x) {}
        throw e;
      }
    }
  }

  window.EtqPrinter = { Printer, buildBuffers, chunkPage, commandFrame, dataFrames, rgbaToBitmap, packColumns, rotate };
})();
