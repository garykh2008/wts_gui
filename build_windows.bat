@echo off
set "SCRIPT_DIR=%~dp0"
set "RELEASE_DIR=%SCRIPT_DIR%release\windows"

cd /d "%~dp0"

echo Building WTS GUI for Windows...

:: Check if PyInstaller is installed
where pyinstaller >nul 2>nul
if %errorlevel% neq 0 (
    echo PyInstaller not found. Installing...
    pip install pyinstaller
)

:: pywin32 is needed for the Windows service integration
python -c "import win32serviceutil" >nul 2>nul
if %errorlevel% neq 0 (
    echo pywin32 not found. Installing...
    pip install pywin32
)

:: Clean previous build
if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

:: Run PyInstaller
:: --onefile: Bundle everything into a single executable
:: --windowed: No console window
:: --add-data: Include README.md (Windows separator is ';')
pyinstaller --name wts_gui --onefile --windowed ^
  --add-data "README.md;." --add-data "web;web" ^
  --hidden-import=servicemanager --hidden-import=win32timezone ^
  --hidden-import=win32serviceutil --hidden-import=win32service ^
  --hidden-import=win32event ^
  wts_gui.py

if %errorlevel% equ 0 (
    echo.
    echo Build Successful!
    
    :: Create release directory if it doesn't exist
    if not exist "%RELEASE_DIR%" mkdir "%RELEASE_DIR%"
    
    :: Move executable to release directory
    move /Y "dist\wts_gui.exe" "%RELEASE_DIR%\"
    
    echo Executable moved to: %RELEASE_DIR%\wts_gui.exe
    
    :: Clean up build artifacts
    rmdir /s /q build
    rmdir /s /q dist
    del wts_gui.spec
) else (
    echo.
    echo Build Failed!
)

pause
