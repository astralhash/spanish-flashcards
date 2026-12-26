/* VocabES QR code generator: ISO/IEC 18004 Byte mode, ECC Level M, Versions 1–20.
   Pure JS, zero dependencies, no DOM. Works as a classic browser script (window.QR)
   and as a CJS module (module.exports), like core.cjs and conj.cjs. */
'use strict';
(function () {
  /* Level M error correction parameters for versions 1..20 (index = version):
     [ecCodewordsPerBlock, numBlocks] */
  var EC_M = [
    null,
    [10, 1], [16, 1], [26, 1], [18, 2], [24, 2],
    [16, 4], [18, 4], [22, 4], [22, 5], [26, 5],
    [30, 5], [22, 8], [22, 9], [24, 9], [24, 10],
    [28, 10], [28, 11], [26, 13], [26, 14], [26, 16]
  ];

  /* Alignment pattern center coordinates for versions 1..20 */
  var ALIGN = [
    null,
    [],
    [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
    [6, 30, 54], [6, 32, 58], [6, 34, 62],
    [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
    [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90]
  ];

  /* GF(256) with primitive polynomial 0x11D */
  var GF_EXP = new Uint8Array(512);
  var GF_LOG = new Uint8Array(256);
  (function initGF() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGenerator(degree) {
    var poly = new Uint8Array(degree + 1);
    poly[0] = 1;
    for (var i = 0; i < degree; i++) {
      var root = GF_EXP[i];
      for (var j = i + 1; j >= 1; j--) {
        poly[j] = poly[j] ^ gfMul(poly[j - 1], root);
      }
    }
    return poly;
  }

  function rsCompute(data, ecLen) {
    var gen = rsGenerator(ecLen);
    var rem = new Uint8Array(ecLen);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ rem[0];
      for (var j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (var k = 0; k < ecLen; k++) {
          rem[k] ^= gfMul(gen[k + 1], factor);
        }
      }
    }
    return rem;
  }

  function toUtf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      } else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var cp = 0x10000 + (((c - 0xD800) << 10) | (c2 - 0xDC00));
        out.push(
          0xF0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3F),
          0x80 | ((cp >> 6) & 0x3F),
          0x80 | (cp & 0x3F)
        );
      } else {
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      }
    }
    return out;
  }

  function rawDataModules(ver) {
    var res = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      var n = ALIGN[ver].length;
      res -= (25 * n - 10) * n - 55;
      if (ver >= 7) res -= 36;
    }
    return res;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 20; v++) {
      var totalCw = rawDataModules(v) >> 3;
      var ec = EC_M[v];
      var dataCw = totalCw - ec[0] * ec[1];
      var headerBits = 4 + (v < 10 ? 8 : 16);
      var capBytes = ((dataCw * 8) - headerBits) >> 3;
      if (byteLen <= capBytes) return v;
    }
    throw new Error('QR payload too large (' + byteLen + ' bytes)');
  }

  function buildCodewords(bytes, ver) {
    var totalCw = rawDataModules(ver) >> 3;
    var ecPerBlock = EC_M[ver][0];
    var numBlocks = EC_M[ver][1];
    var dataCw = totalCw - ecPerBlock * numBlocks;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }

    /* Byte mode (0100) + length + payload + terminator */
    pushBits(0x4, 4);
    pushBits(bytes.length, ver < 10 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    var maxBits = dataCw * 8;
    var term = Math.min(4, maxBits - bits.length);
    for (var t = 0; t < term; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var data = new Uint8Array(dataCw);
    var byteIdx = 0;
    for (var b = 0; b < bits.length; b += 8) {
      var v = 0;
      for (var k = 0; k < 8; k++) v = (v << 1) | bits[b + k];
      data[byteIdx++] = v;
    }
    var pad = 0xEC;
    while (byteIdx < dataCw) {
      data[byteIdx++] = pad;
      pad = pad === 0xEC ? 0x11 : 0xEC;
    }

    /* Split into RS blocks & interleave */
    var shortBlockLen = Math.floor(totalCw / numBlocks);
    var numLong = totalCw % numBlocks;
    var numShort = numBlocks - numLong;
    var shortDataLen = shortBlockLen - ecPerBlock;

    var blocks = [];
    var ecBlocks = [];
    var offset = 0;
    for (var blk = 0; blk < numBlocks; blk++) {
      var len = shortDataLen + (blk < numShort ? 0 : 1);
      var slice = data.subarray(offset, offset + len);
      offset += len;
      blocks.push(slice);
      ecBlocks.push(rsCompute(slice, ecPerBlock));
    }

    var out = new Uint8Array(totalCw);
    var pos = 0;
    var maxDataLen = shortDataLen + (numLong > 0 ? 1 : 0);
    for (var d = 0; d < maxDataLen; d++) {
      for (var bi = 0; bi < numBlocks; bi++) {
        if (d < blocks[bi].length) out[pos++] = blocks[bi][d];
      }
    }
    for (var e = 0; e < ecPerBlock; e++) {
      for (var bj = 0; bj < numBlocks; bj++) {
        out[pos++] = ecBlocks[bj][e];
      }
    }
    return out;
  }

  function makeMatrix(ver) {
    var size = ver * 4 + 17;
    var modules = new Uint8Array(size * size);
    var isFunc = new Uint8Array(size * size);

    function setFunc(r, c, dark) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r * size + c] = dark ? 1 : 0;
      isFunc[r * size + c] = 1;
    }

    /* Finder patterns + separators */
    function drawFinder(r0, c0) {
      for (var dr = -1; dr <= 7; dr++) {
        for (var dc = -1; dc <= 7; dc++) {
          var r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          var d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          setFunc(r, c, d !== 2 && d !== 4);
        }
      }
    }
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    /* Timing patterns */
    for (var i = 0; i < size; i++) {
      if (!isFunc[6 * size + i]) setFunc(6, i, (i & 1) === 0);
      if (!isFunc[i * size + 6]) setFunc(i, 6, (i & 1) === 0);
    }

    /* Alignment patterns */
    var coords = ALIGN[ver];
    for (var ai = 0; ai < coords.length; ai++) {
      for (var aj = 0; aj < coords.length; aj++) {
        var cr = coords[ai], cc = coords[aj];
        if ((ai === 0 && aj === 0) ||
            (ai === 0 && aj === coords.length - 1) ||
            (ai === coords.length - 1 && aj === 0)) continue;
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            var d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, d !== 1);
          }
        }
      }
    }

    /* Reserve format info areas + dark module */
    for (var fi = 0; fi <= 8; fi++) {
      if (fi !== 6) {
        setFunc(8, fi, false);
        setFunc(fi, 8, false);
      }
    }
    for (var fj = 0; fj < 8; fj++) {
      setFunc(8, size - 1 - fj, false);
      setFunc(size - 1 - fj, 8, false);
    }
    setFunc(size - 8, 8, true);

    /* Version info (versions 7+) */
    if (ver >= 7) {
      var rem = ver;
      for (var vi = 0; vi < 12; vi++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      var vbits = (ver << 12) | rem;
      for (var vb = 0; vb < 18; vb++) {
        var dark = ((vbits >>> vb) & 1) !== 0;
        var a = size - 11 + (vb % 3);
        var b = Math.floor(vb / 3);
        setFunc(a, b, dark);
        setFunc(b, a, dark);
      }
    }

    return { size: size, modules: modules, isFunc: isFunc, setFunc: setFunc };
  }

  function placeData(mat, codewords) {
    var size = mat.size;
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    var up = true;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        var r = up ? size - 1 - vert : vert;
        for (var j = 0; j < 2; j++) {
          var c = right - j;
          var idx = r * size + c;
          if (!mat.isFunc[idx]) {
            var dark = false;
            if (bitIdx < totalBits) {
              dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
              bitIdx++;
            }
            mat.modules[idx] = dark ? 1 : 0;
          }
        }
      }
      up = !up;
    }
  }

  function writeFormat(mat, mask) {
    /* Level M = 00 -> 5-bit data is just mask (0..7) */
    var data = mask & 7;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;
    var size = mat.size;

    /* Top-left copy: bit 14 (MSB) at (8,0) .. bit 0 (LSB) at (0,8) */
    for (var k = 0; k <= 5; k++) mat.setFunc(8, k, ((bits >>> (14 - k)) & 1) !== 0);
    mat.setFunc(8, 7, ((bits >>> 8) & 1) !== 0);
    mat.setFunc(8, 8, ((bits >>> 7) & 1) !== 0);
    mat.setFunc(7, 8, ((bits >>> 6) & 1) !== 0);
    for (var m = 0; m <= 5; m++) mat.setFunc(5 - m, 8, ((bits >>> (5 - m)) & 1) !== 0);

    /* Second copy: bits 14..8 at (size-1..size-7, 8), bits 7..0 at (8, size-8..size-1) */
    for (var p = 0; p < 7; p++) mat.setFunc(size - 1 - p, 8, ((bits >>> (14 - p)) & 1) !== 0);
    for (var q = 0; q < 8; q++) mat.setFunc(8, size - 8 + q, ((bits >>> (7 - q)) & 1) !== 0);
    mat.setFunc(size - 8, 8, true);
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return ((r + c) & 1) === 0;
      case 1: return (r & 1) === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (((r >>> 1) + Math.floor(c / 3)) & 1) === 0;
      case 5: return ((r * c) & 1) + ((r * c) % 3) === 0;
      case 6: return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0;
      case 7: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
    }
    return false;
  }

  function applyMask(mat, mask) {
    var size = mat.size;
    for (var r = 0; r < size; r++) {
      for (var c = 0; c < size; c++) {
        var idx = r * size + c;
        if (!mat.isFunc[idx] && maskBit(mask, r, c)) {
          mat.modules[idx] ^= 1;
        }
      }
    }
  }

  function penaltyScore(modules, size) {
    var pen = 0;
    var r, c, run, prev, dark = 0;

    /* N1: horizontal and vertical runs >= 5 */
    for (r = 0; r < size; r++) {
      prev = -1; run = 0;
      for (c = 0; c < size; c++) {
        var v = modules[r * size + c];
        if (v) dark++;
        if (v === prev) {
          run++;
          if (run === 5) pen += 3;
          else if (run > 5) pen += 1;
        } else { prev = v; run = 1; }
      }
    }
    for (c = 0; c < size; c++) {
      prev = -1; run = 0;
      for (r = 0; r < size; r++) {
        var v2 = modules[r * size + c];
        if (v2 === prev) {
          run++;
          if (run === 5) pen += 3;
          else if (run > 5) pen += 1;
        } else { prev = v2; run = 1; }
      }
    }

    /* N2: 2x2 blocks of same color */
    for (r = 0; r < size - 1; r++) {
      for (c = 0; c < size - 1; c++) {
        var a = modules[r * size + c];
        if (a === modules[r * size + c + 1] &&
            a === modules[(r + 1) * size + c] &&
            a === modules[(r + 1) * size + c + 1]) {
          pen += 3;
        }
      }
    }

    /* N3: finder-like 1:1:3:1:1 with 4 light modules on either side */
    function isFinderLike(get, len) {
      var hits = 0;
      for (var i = 0; i <= len - 11; i++) {
        if (get(i) === 1 && get(i + 1) === 0 && get(i + 2) === 1 && get(i + 3) === 1 &&
            get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 &&
            get(i + 7) === 0 && get(i + 8) === 0 && get(i + 9) === 0 && get(i + 10) === 0) hits++;
        if (get(i) === 0 && get(i + 1) === 0 && get(i + 2) === 0 && get(i + 3) === 0 &&
            get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 &&
            get(i + 7) === 1 && get(i + 8) === 1 && get(i + 9) === 0 && get(i + 10) === 1) hits++;
      }
      return hits;
    }
    for (r = 0; r < size; r++) {
      pen += 40 * isFinderLike(function (i) { return modules[r * size + i]; }, size);
    }
    for (c = 0; c < size; c++) {
      pen += 40 * isFinderLike(function (i) { return modules[i * size + c]; }, size);
    }

    /* N4: dark ratio deviation from 50% */
    var total = size * size;
    var k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
    pen += k * 10;
    return pen;
  }

  function encode(text) {
    var bytes = toUtf8Bytes(String(text || ''));
    var ver = pickVersion(bytes.length);
    var codewords = buildCodewords(bytes, ver);
    var mat = makeMatrix(ver);
    placeData(mat, codewords);

    var bestMask = 0;
    var bestPen = Infinity;
    for (var m = 0; m < 8; m++) {
      applyMask(mat, m);
      writeFormat(mat, m);
      var pen = penaltyScore(mat.modules, mat.size);
      if (pen < bestPen) {
        bestPen = pen;
        bestMask = m;
      }
      applyMask(mat, m); /* undo */
    }
    applyMask(mat, bestMask);
    writeFormat(mat, bestMask);
    return { version: ver, mask: bestMask, size: mat.size, modules: mat.modules };
  }

  function toSvg(text, opts) {
    var qr = encode(text);
    var quiet = (opts && typeof opts.quiet === 'number') ? opts.quiet : 4;
    var dim = qr.size + quiet * 2;
    var d = [];
    for (var r = 0; r < qr.size; r++) {
      var c = 0;
      while (c < qr.size) {
        if (!qr.modules[r * qr.size + c]) { c++; continue; }
        var start = c;
        while (c < qr.size && qr.modules[r * qr.size + c]) c++;
        d.push('M' + (start + quiet) + ' ' + (r + quiet) + 'h' + (c - start) + 'v1h-' + (c - start) + 'z');
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + ' ' + dim +
      '" shape-rendering="crispEdges" role="img" aria-label="QR code">' +
      '<rect width="100%" height="100%" fill="#fff"/>' +
      '<path fill="#000" d="' + d.join('') + '"/>' +
      '</svg>';
  }

  var api = { encode: encode, toSvg: toSvg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.QR = api;
})();
