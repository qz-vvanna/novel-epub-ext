/* 最小 EPUB 3 生成器：stored zip + 纯文本章节。不依赖任何外部库。 */
const EPUB = (() => {
  const enc = new TextEncoder();

  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zip(files) {
    const parts = [], central = [];
    let off = 0;
    const d = new Date();
    const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
    const date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;

    for (const f of files) {
      const nb = enc.encode(f.name);
      const data = f.data;
      const crc = crc32(data);

      const lh = new Uint8Array(30 + nb.length);
      const v = new DataView(lh.buffer);
      v.setUint32(0, 0x04034b50, true);
      v.setUint16(4, 20, true);
      v.setUint16(6, 0x0800, true);
      v.setUint16(8, 0, true);
      v.setUint16(10, time, true);
      v.setUint16(12, date, true);
      v.setUint32(14, crc, true);
      v.setUint32(18, data.length, true);
      v.setUint32(22, data.length, true);
      v.setUint16(26, nb.length, true);
      v.setUint16(28, 0, true);
      lh.set(nb, 30);
      parts.push(lh, data);

      const ch = new Uint8Array(46 + nb.length);
      const w = new DataView(ch.buffer);
      w.setUint32(0, 0x02014b50, true);
      w.setUint16(4, 20, true);
      w.setUint16(6, 20, true);
      w.setUint16(8, 0x0800, true);
      w.setUint16(10, 0, true);
      w.setUint16(12, time, true);
      w.setUint16(14, date, true);
      w.setUint32(16, crc, true);
      w.setUint32(20, data.length, true);
      w.setUint32(24, data.length, true);
      w.setUint16(28, nb.length, true);
      w.setUint32(42, off, true);
      ch.set(nb, 46);
      central.push(ch);
      off += lh.length + data.length;
    }

    const csize = central.reduce((a, b) => a + b.length, 0);
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, files.length, true);
    e.setUint16(10, files.length, true);
    e.setUint32(12, csize, true);
    e.setUint32(16, off, true);

    return new Blob([...parts, ...central, end], { type: 'application/epub+zip' });
  }

  /* 正文里偶尔混进控制字符，XML 直接判非法（有些阅读器会整本打不开），先剔掉 */
  const esc = s => String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function build({ title, author, chapters }) {
    const files = [];
    const t = title || '未命名';
    const a = author || '佚名';
    const uuid = 'urn:uuid:' + 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
    const mod = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

    files.push({ name: 'mimetype', data: enc.encode('application/epub+zip') });

    files.push({
      name: 'META-INF/container.xml', data: enc.encode(
`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`)
    });

    const items = chapters.map((c, i) =>
      `    <item id="c${i + 1}" href="Text/c${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join('\n');
    const refs = chapters.map((c, i) => `    <itemref idref="c${i + 1}"/>`).join('\n');

    files.push({
      name: 'OEBPS/content.opf', data: enc.encode(
`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bid">${uuid}</dc:identifier>
    <dc:title>${esc(t)}</dc:title>
    <dc:creator>${esc(a)}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">${mod}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
${items}
  </manifest>
  <spine>
${refs}
  </spine>
</package>`)
    });

    const toc = chapters.map((c, i) =>
      `      <li><a href="Text/c${i + 1}.xhtml">${esc(c.title || ('第 ' + (i + 1) + ' 章'))}</a></li>`).join('\n');

    files.push({
      name: 'OEBPS/nav.xhtml', data: enc.encode(
`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head><title>${esc(t)}</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>目录</h1>
    <ol>
${toc}
    </ol>
  </nav>
</body>
</html>`)
    });

    files.push({
      name: 'OEBPS/style.css', data: enc.encode(
`body{font-family:"Songti SC",serif;line-height:1.9;margin:0 1.2em;color:#111;}
h2{font-size:1.15em;margin:1.4em 0 .8em;font-weight:600;}
p{text-indent:2em;margin:0 0 .7em;}`)
    });

    chapters.forEach((c, i) => {
      const body = (c.paras || []).map(p => `<p>${esc(p)}</p>`).join('\n');
      files.push({
        name: `OEBPS/Text/c${i + 1}.xhtml`, data: enc.encode(
`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head><title>${esc(c.title || '')}</title><link rel="stylesheet" href="../style.css"/></head>
<body>
<h2>${esc(c.title || ('第 ' + (i + 1) + ' 章'))}</h2>
${body}
</body>
</html>`)
      });
    });

    return zip(files);
  }

  return { build };
})();
