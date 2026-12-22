@echo off
chcp 65001 > nul
set PYTHONIOENCODING=utf-8
rem 사용법: DXF 평면도들(또는 폴더)을 이 파일 위로 끌어다 놓으세요.
rem SHP 지적은 .shp 묶음만 끌어다 놓으면 data\zone.json 구역선을 씁니다.
rem 하천구역 레이어 이름이 다르면 아래 RIVER 값을 바꾸세요.
set "RIVER=!!!하천구역(25.07.10)-상류와맞춤"
python "%~dp0preprocess.py" %* --river "%RIVER%" --out "%~dp0..\data"
pause
