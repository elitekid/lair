@echo off
rem Windows shell for the lair terminal command (resources\bin\lair.cmd).
rem Comments are ASCII on purpose: cmd reads batch files in the OEM code page and can misparse non-ASCII bytes.
rem Same job as scripts/cli/lair (sh): run the app executable as Node (ELECTRON_RUN_AS_NODE=1) on dist\cli\lair.cjs.
rem %~dp0 is this folder (resources\bin\); the executable (Lair.exe in the package folder) and resources\app are found from it.
rem
rem Caution: cmd interprets & | ^ < > and % in arguments that are outside double quotes.
rem For long text or text with special characters, pass it through standard input instead of an argument:
rem   type message.txt | lair send 1234abcd -
setlocal
set "ELECTRON_RUN_AS_NODE=1"
set "NODE_OPTIONS="
set "NODE_REPL_EXTERNAL_MODULE="
if not exist "%~dp0..\..\Lair.exe" (
  echo lair: could not find the Lair app files next to "%~dp0" 1>&2
  exit /b 1
)
"%~dp0..\..\Lair.exe" "%~dp0..\app\dist\cli\lair.cjs" %*
exit /b %ERRORLEVEL%
