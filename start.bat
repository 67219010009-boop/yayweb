@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ผิดพลาด] ไม่พบ Node.js ในเครื่องนี้
  echo กรุณาติดตั้ง Node.js LTS จาก https://nodejs.org แล้วลองเปิดใหม่อีกครั้ง
  echo หรือดูวิธีรันด้วย Docker ในไฟล์ README.md
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo กำลังติดตั้งแพ็กเกจครั้งแรก...
  call npm install
  if errorlevel 1 (
    echo [ผิดพลาด] ติดตั้งแพ็กเกจไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ต
    pause
    exit /b 1
  )
)

set PORT=%PORT%
if "%PORT%"=="" set PORT=3000

echo กำลังเปิดระบบห้องสมุดดิวอี้ที่ http://127.0.0.1:%PORT%
echo (ปิดหน้าต่างนี้เมื่อต้องการหยุดระบบ)
start "" "http://127.0.0.1:%PORT%"
node server.js
pause
