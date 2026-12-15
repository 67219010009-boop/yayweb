'use strict';

const { initDb } = require('./db');
const { validateDdc } = require('./ddc');

const SAMPLE_BOOKS = [
  { book_code: 'BK-0001', ddc_code: '005.133', call_number: '005.133 ส12ก', title: 'การพัฒนาเว็บด้วย Node.js และ Express', author: 'สมชาย ใจดี', publisher: 'สำนักพิมพ์โค้ดไทย', publish_year: '2568' },
  { book_code: 'BK-0101', ddc_code: '158.1', call_number: '158.1 ว45ค', title: 'คิดอย่างเป็นระบบและจิตวิทยาการเรียนรู้', author: 'วิภา สุขสันต์', publisher: 'ปัญญาบุ๊คส์', publish_year: '2567' },
  { book_code: 'BK-0201', ddc_code: '294.3', call_number: '294.3 พ72พ', title: 'พระพุทธศาสนาเบื้องต้นสำหรับเยาวชน', author: 'พระมหาสมพงษ์', publisher: 'ธรรมสภา', publish_year: '2566' },
  { book_code: 'BK-0301', ddc_code: '330.1', call_number: '330.1 อ51ศ', title: 'เศรษฐศาสตร์และสังคมยุคดิจิทัล', author: 'อรุณ ศรีสวัสดิ์', publisher: 'จุฬาฯ', publish_year: '2567' },
  { book_code: 'BK-0401', ddc_code: '495.913', call_number: '495.913 ร23พ', title: 'พจนานุกรมภาษาไทยฉบับมาตรฐาน', author: 'ราชบัณฑิตยสภา', publisher: 'นานมีบุ๊คส์', publish_year: '2565' },
  { book_code: 'BK-0501', ddc_code: '530.1', call_number: '530.1 น38ฟ', title: 'ฟิสิกส์และดาราศาสตร์สมัยใหม่', author: 'นพดล วิทยา', publisher: 'สารคดี', publish_year: '2568' },
  { book_code: 'BK-0601', ddc_code: '641.595', call_number: '641.595 ม42ต', title: 'ตำรับอาหารไทยพื้นบ้าน 4 ภาค', author: 'มณีรัตน์ โภชนา', publisher: 'แสงแดด', publish_year: '2566' },
  { book_code: 'BK-0701', ddc_code: '770.2', call_number: '770.2 ธ29ศ', title: 'ศิลปะการถ่ายภาพและการจัดองค์ประกอบ', author: 'ธนากร ศิลป์', publisher: 'บ้านและสวน', publish_year: '2567' },
  { book_code: 'BK-0801', ddc_code: '895.913', call_number: '895.913 ค71ส', title: 'สี่แผ่นดิน', author: 'ม.ร.ว.คึกฤทธิ์ ปราโมช', publisher: 'ดอกหญ้า', publish_year: '2564' },
  { book_code: 'BK-0901', ddc_code: '959.3', call_number: '959.3 ช55ป', title: 'ประวัติศาสตร์ไทยและภูมิศาสตร์เอเชียตะวันออกเฉียงใต้', author: 'ชาญวิทย์ ประวัติ', publisher: 'มติชน', publish_year: '2567' },
];

const SAMPLE_MEMBERS = [
  { member_code: 'M-001', name: 'กิตติพงษ์ รักเรียน', department: 'ม.4/1', phone: '081-234-5678' },
  { member_code: 'M-002', name: 'นภัสสร อ่านเก่ง', department: 'ม.5/2', phone: '082-345-6789' },
  { member_code: 'M-003', name: 'ครูสมศรี บรรณารักษ์', department: 'หมวดภาษาไทย', phone: '089-111-2222' },
];

async function seed(dbPath) {
  const db = await initDb(dbPath);
  const now = new Date().toISOString();
  let booksAdded = 0;
  let membersAdded = 0;

  db.transaction(() => {
    for (const b of SAMPLE_BOOKS) {
      const ddc = validateDdc(b.ddc_code);
      if (!ddc.ok) throw new Error(`Invalid sample DDC: ${b.ddc_code}`);
      const res = db.run(
        `INSERT OR IGNORE INTO books
          (book_code, title, author, isbn, ddc_code, ddc_main, call_number, publisher, publish_year, status, created_at)
         VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, 'available', ?)`,
        [b.book_code, b.title, b.author, ddc.normalized, ddc.main, b.call_number, b.publisher, b.publish_year, now]
      );
      booksAdded += res.changes;
    }

    for (const m of SAMPLE_MEMBERS) {
      const res = db.run(
        'INSERT OR IGNORE INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
        [m.member_code, m.name, m.department, m.phone, now]
      );
      membersAdded += res.changes;
    }
  });

  db.close();
  return { booksAdded, membersAdded };
}

if (require.main === module) {
  seed(process.env.DB_PATH)
    .then(({ booksAdded, membersAdded }) => {
      console.log(`เพิ่มข้อมูลตัวอย่างเรียบร้อย: หนังสือ ${booksAdded} เล่ม, สมาชิก ${membersAdded} คน`);
    })
    .catch((err) => {
      console.error('เพิ่มข้อมูลตัวอย่างไม่สำเร็จ:', err.message);
      process.exit(1);
    });
}

module.exports = { seed };
