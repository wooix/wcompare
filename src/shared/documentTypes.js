// src/shared/documentTypes.js — 뷰어로 열 수 있는 문서 종류. 순수 CJS(main·renderer 공용, 의존성 없음).
//
// 새 형식을 더하려면 TYPES에 한 줄을 더하고 main/documentFormats.js에 어댑터를 등록한다.
const TYPES = Object.freeze({
  pdf: Object.freeze(['pdf']),
  powerpoint: Object.freeze(['pptx', 'ppt']),
});

const viewExtensions = Object.freeze(Object.values(TYPES).flat());

function extension(file) {
  const match = /\.([^./\\]+)$/.exec(typeof file === 'string' ? file : '');
  return match ? match[1].toLowerCase() : '';
}

/** @returns {'pdf'|'powerpoint'|null} */
function documentType(file) {
  const ext = extension(file);
  return (ext && Object.keys(TYPES).find(type => TYPES[type].includes(ext))) || null;
}

const isViewable = file => documentType(file) !== null;
const isPowerPoint = file => documentType(file) === 'powerpoint';

module.exports = { TYPES, viewExtensions, extension, documentType, isViewable, isPowerPoint };
