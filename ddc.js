'use strict';

const DDC_CLASSES = Object.freeze([
  Object.freeze({ code: '000', name: 'คอมพิวเตอร์ ความรู้ทั่วไป และบรรณารักษศาสตร์' }),
  Object.freeze({ code: '100', name: 'ปรัชญา และจิตวิทยา (จริยธรรม, การคิด, โหราศาสตร์)' }),
  Object.freeze({ code: '200', name: 'ศาสนา (ศาสนาพุทธ, คริสต์, อิสลาม และประวัติศาสนา)' }),
  Object.freeze({ code: '300', name: 'สังคมศาสตร์, การเมือง, เศรษฐศาสตร์, กฎหมาย, การศึกษา, ประเพณี' }),
  Object.freeze({ code: '400', name: 'ภาษาศาสตร์ (ภาษาไทย, ภาษาอังกฤษ, พจนานุกรม, ไวยากรณ์)' }),
  Object.freeze({ code: '500', name: 'วิทยาศาสตร์ (คณิตศาสตร์, ฟิสิกส์, เคมี, ชีววิทยา, ดาราศาสตร์)' }),
  Object.freeze({ code: '600', name: 'เทคโนโลยี หรือวิทยาศาสตร์ประยุกต์ (แพทยศาสตร์, วิศวกรรม, เกษตร, อาหาร)' }),
  Object.freeze({ code: '700', name: 'ศิลปะ และนันทนาการ (ศิลปะการวาดภาพ, ดนตรี, การกีฬา, การถ่ายภาพ)' }),
  Object.freeze({ code: '800', name: 'วรรณคดี (นวนิยาย, เรื่องสั้น, บทกวีของชาติต่างๆ)' }),
  Object.freeze({ code: '900', name: 'ภูมิศาสตร์ และประวัติศาสตร์ (ประวัติศาสตร์ท้องถิ่น, ชีวประวัติ)' }),
]);

const DDC_MAP = new Map(DDC_CLASSES.map((c) => [c.code, c.name]));
const DDC_PATTERN = /^\d{3}(\.\d{1,6})?$/;

function validateDdc(code) {
  if (typeof code !== 'string') {
    return { ok: false, error: 'กรุณาระบุเลขหมู่ดิวอี้ (เช่น 000 หรือ 005.133)' };
  }
  const normalized = code.trim();
  if (!DDC_PATTERN.test(normalized)) {
    return { ok: false, error: 'เลขหมู่ดิวอี้ต้องเป็นตัวเลข 3 หลัก และทศนิยมไม่เกิน 6 ตำแหน่ง (เช่น 005.133)' };
  }
  const main = `${normalized[0]}00`;
  return { ok: true, normalized, main };
}

function getDdcName(mainCode) {
  return DDC_MAP.get(mainCode) || '';
}

module.exports = { DDC_CLASSES, validateDdc, getDdcName };
