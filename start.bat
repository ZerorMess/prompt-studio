@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
set PYTHONUTF8=1
set PYTHONUNBUFFERED=1
set PYTHONIOENCODING=utf-8
echo.
echo   提示詞工作室
echo   啟動後請用瀏覽器開啟 http://127.0.0.1:8765
echo   結束請在這個視窗按 Ctrl+C
echo.
where py >nul 2>&1
if %ERRORLEVEL%==0 (
  py -3 serve.py
) else (
  python serve.py
)
echo.
pause
