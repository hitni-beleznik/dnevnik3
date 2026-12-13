// WHATWG TextDecoder does not support DOS code page 852.
const cp852 = Array.from('ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´­˝˛ˇ˘§÷¸°¨˙űŘř■ ');
export const csvEncodings=['utf-8','windows-1250','windows-1251','cp852'];

function decode(bytes,encoding) {
  if (encoding==='cp852') return Array.from(bytes,byte=>byte<128?String.fromCharCode(byte):cp852[byte-128]).join('');
  return new TextDecoder(encoding,{fatal:true}).decode(bytes);
}

function score(text,encoding) {
  const count=pattern=>text.match(pattern)?.length ?? 0;
  let rank=count(/[čćžšđČĆŽŠĐ]/gu)*4-count(/[\u0080-\u009f\u2500-\u259f]/gu)*20;
  if (encoding==='windows-1251') {
    rank+=count(/[А-ШЂЋЏЉЊЈа-шђћџљњј]/gu)*2;
    rank-=count(/[ЁЪЫЬЭЮЯЩёъыьэюящ]/gu)*10;
    rank-=count(/[A-Za-z][А-я]|[А-я][A-Za-z]/gu)*8;
    rank+=count(/[ЂЋЏЉЊЈђћџљњј]/gu)*2;
  }
  return rank;
}

export function decodeCsv(bytes,override) {
  if (override) return {csv:decode(bytes,override),encoding:override};
  try { return {csv:decode(bytes,'utf-8'),encoding:'utf-8'}; } catch {}
  const candidates=[];
  for (const encoding of csvEncodings.slice(1)) {
    try {
      const csv=decode(bytes,encoding);
      candidates.push({csv,encoding,rank:score(csv,encoding)});
    } catch {}
  }
  candidates.sort((a,b)=>b.rank-a.rank);
  if (!candidates.length) throw new Error('csv_encoding');
  const [{csv,encoding}]=candidates;
  return {csv,encoding};
}
