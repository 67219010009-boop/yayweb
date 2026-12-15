#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
export PATH="$HOME/.local/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "[ผิดพลาด] ไม่พบ Node.js ในเครื่องนี้"
  echo "กรุณาติดตั้ง Node.js LTS (https://nodejs.org) หรือรันด้วย Docker ดูรายละเอียดใน README.md"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "กำลังติดตั้งแพ็กเกจครั้งแรก..."
  npm install
fi

PORT="${PORT:-3000}"
echo "กำลังเปิดระบบห้องสมุดดิวอี้ที่ http://127.0.0.1:${PORT}"
echo "(กด Ctrl+C เพื่อหยุดการทำงาน)"

if command -v xdg-open >/dev/null 2>&1; then
  (sleep 1 && xdg-open "http://127.0.0.1:${PORT}" >/dev/null 2>&1) &
elif command -v open >/dev/null 2>&1; then
  (sleep 1 && open "http://127.0.0.1:${PORT}" >/dev/null 2>&1) &
fi

exec node server.js
