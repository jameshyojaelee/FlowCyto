import type { SyntheticChannelSpec } from './types.js';

/**
 * Minimal self-contained FCS 3.1 binary serializer used to produce
 * deterministic starter `.fcs` fixtures inside `@flowcyto/cyto-data`
 * without creating a circular dependency on `@flowcyto/cyto-core`.
 */
export function encodeSimpleFcs31(options: {
  channels: SyntheticChannelSpec[];
  columns: Float32Array[];
  keywords?: Record<string, string>;
}): Uint8Array {
  const { channels, columns, keywords = {} } = options;
  const par = channels.length;
  const tot = par > 0 ? columns[0].length : 0;
  let delimiter = '/';

  const kw: Record<string, string> = {
    $BEGINANALYSIS: '0',
    $ENDANALYSIS: '0',
    $BEGINSTEXT: '0',
    $ENDSTEXT: '0',
    $BYTEORD: '1,2,3,4',
    $DATATYPE: 'F',
    $MODE: 'L',
    $NEXTDATA: '0',
    $PAR: String(par),
    $TOT: String(tot),
    $SYS: 'FlowCyto Synthetic Engine 0.1',
    $TIMESTEP: '0.01',
  };

  const setKw = (key: string, val: string) => {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(kw)) {
      if (existing.toUpperCase() === upper && existing !== key) {
        delete kw[existing];
      }
    }
    kw[key] = val;
  };

  for (const [rawKey, v] of Object.entries(keywords)) {
    if (rawKey.length > 0) {
      setKw(rawKey.startsWith('$') ? rawKey.toUpperCase() : rawKey, v);
    }
  }

  // Re-enforce structural FCS 3.1 keywords after user overrides
  setKw('$BEGINANALYSIS', '0');
  setKw('$ENDANALYSIS', '0');
  setKw('$BEGINSTEXT', '0');
  setKw('$ENDSTEXT', '0');
  setKw('$BYTEORD', '1,2,3,4');
  setKw('$DATATYPE', 'F');
  setKw('$MODE', 'L');
  setKw('$PAR', String(par));
  setKw('$TOT', String(tot));

  const hasAnyStain = channels.some((c) => Boolean(c.stain && c.stain.trim().length > 0));
  for (let i = 0; i < par; i++) {
    const ch = channels[i];
    const idx = i + 1;
    setKw(`$P${idx}N`, ch.name);
    if (ch.stain && ch.stain.trim().length > 0) {
      setKw(`$P${idx}S`, ch.stain);
    } else if (!hasAnyStain) {
      setKw(`$P${idx}S`, ' ');
    }
    setKw(`$P${idx}B`, '32');
    setKw(`$P${idx}E`, '0,0');
    setKw(`$P${idx}R`, String(ch.range));
    setKw(`$P${idx}G`, String(ch.gain ?? 1));
    if (ch.voltage !== undefined) setKw(`$P${idx}V`, String(ch.voltage));
    if (ch.display) {
      setKw(`$P${idx}D`, ch.display === 'LOG' ? 'Logarithmic,4,0.1' : `Linear,0,${ch.range}`);
    }
  }

  // Coerce empty keyword values "" to " " per FCS 3.1 §3.2.4
  for (const k of Object.keys(kw)) {
    if (kw[k] === '') kw[k] = ' ';
  }
  setKw('$BEGINDATA', '0');
  setKw('$ENDDATA', '0');

  // Auto-select a safe ASCII delimiter if any key contains '/' or any token starts with '/'
  const kwKeys = Object.keys(kw);
  const allTokens = [...kwKeys, ...Object.values(kw)];
  if (kwKeys.some((k) => k.includes(delimiter)) || allTokens.some((s) => s.startsWith(delimiter))) {
    const candidates = ['/', '\x0c', '|', '\x1e', '\x1f', '!', '^', '~', '\\'];
    const safe =
      candidates.find((d) => allTokens.every((s) => !s.includes(d))) ??
      candidates.find(
        (d) => kwKeys.every((k) => !k.includes(d)) && allTokens.every((s) => !s.startsWith(d)),
      );
    if (safe) delimiter = safe;
  }

  const escapeVal = (s: string): string => s.replaceAll(delimiter, delimiter + delimiter);

  const encoder = new TextEncoder();
  const dataByteLen = tot * par * 4;

  // Converge $BEGINDATA / $ENDDATA offsets and only break after textBytes matches converged offsets
  let beginData = 0;
  let endData = 0;
  let textBytes = new Uint8Array(0);
  const textStart = 256;
  let textEnd = textStart;

  if (dataByteLen === 0) {
    setKw('$BEGINDATA', '0');
    setKw('$ENDDATA', '0');
    let text = delimiter;
    for (const [k, v] of Object.entries(kw)) {
      text += `${escapeVal(k)}${delimiter}${escapeVal(v === '' ? ' ' : v)}${delimiter}`;
    }
    textBytes = encoder.encode(text);
    textEnd = textStart + textBytes.length - 1;
  } else {
    for (let pass = 0; pass < 10; pass++) {
      setKw('$BEGINDATA', String(beginData));
      setKw('$ENDDATA', String(endData));
      let text = delimiter;
      for (const [k, v] of Object.entries(kw)) {
        text += `${escapeVal(k)}${delimiter}${escapeVal(v === '' ? ' ' : v)}${delimiter}`;
      }
      textBytes = encoder.encode(text);
      textEnd = textStart + textBytes.length - 1;
      const nextBegin = textEnd + 1;
      const nextEnd = nextBegin + dataByteLen - 1;
      if (nextBegin === beginData && nextEnd === endData) {
        break;
      }
      beginData = nextBegin;
      endData = nextEnd;
    }
  }

  const totalBytes = dataByteLen > 0 ? beginData + dataByteLen : textEnd + 1;
  const out = new Uint8Array(totalBytes);

  // 58-byte FCS 3.1 HEADER (per §3.2.15, if either DATA offset > 99,999,999, BOTH header DATA offsets MUST be 0)
  const pad8 = (n: number): string => String(n > 99_999_999 ? 0 : n).padStart(8, ' ');
  const dataExceedsHeader = beginData > 99_999_999 || endData > 99_999_999;
  const hdrBeginData = dataExceedsHeader ? 0 : beginData;
  const hdrEndData = dataExceedsHeader ? 0 : endData;
  const headerStr =
    'FCS3.1' +
    '    ' +
    pad8(textStart) +
    pad8(textEnd) +
    pad8(hdrBeginData) +
    pad8(hdrEndData) +
    pad8(0) +
    pad8(0);
  const headerBytes = encoder.encode(headerStr);
  out.set(headerBytes, 0);
  // Pad bytes 58..255 with spaces
  out.fill(0x20, headerBytes.length, textStart);
  out.set(textBytes, textStart);

  // Write interleaved float32 little-endian DATA segment
  if (dataByteLen > 0) {
    const view = new DataView(out.buffer, out.byteOffset + beginData, dataByteLen);
    let offset = 0;
    for (let e = 0; e < tot; e++) {
      for (let c = 0; c < par; c++) {
        view.setFloat32(offset, columns[c][e], true);
        offset += 4;
      }
    }
  }

  return out;
}
