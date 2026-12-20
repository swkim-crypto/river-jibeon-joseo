@echo off
chcp 65001 > nul
set PYTHONIOENCODING=utf-8
rem 사용법: DXF 파일을 이 파일 위로 끌어다 놓으면 하천구역 후보 레이어 목록을 보여줍니다.
python "%~dp0preprocess.py" %* --list-layers
pause
