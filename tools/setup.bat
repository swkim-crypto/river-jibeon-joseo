@echo off
chcp 65001 > nul
rem 처음 한 번만 실행: 변환에 필요한 파이썬 패키지 설치
python -m pip install -r "%~dp0requirements.txt"
pause
