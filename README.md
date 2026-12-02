# 운동 기록 앱

크로스핏 WOD·헬스 기구 기록, 하루 기록마다 사진 첨부, 월별 참여 통계, 구글 캘린더 연동이 되는 웹앱(PWA)입니다.
휴대폰 브라우저에서 열고 "홈 화면에 추가"하면 앱처럼 쓸 수 있습니다.

## 기능
- **캘린더 탭**: 월 달력에 운동한 날 표시(주황=크로스핏, 파랑=헬스, 회색=구글 일정). 날짜를 누르면 그날 기록·사진·구글 일정이 보입니다.
- **기록 탭**: 크로스핏(WOD 이름·형식·내용·기록·Rx/Scaled) 또는 헬스(기구·세트·횟수·무게) 입력, 메모, 사진 여러 장 첨부.
  "구글 캘린더에도 추가"를 체크하면 그날 종일 일정으로 등록됩니다(수정·삭제도 함께 반영).
- **통계 탭**: 연도별 총 운동일, 월별 참여일·참여율 막대, 월별 상세 목록.
- **설정 탭**: 구글 연동, 헬스 기구 자동완성 목록 편집, 백업(JSON) 저장/불러오기.

데이터와 사진은 **그 기기 브라우저(IndexedDB)** 에 저장됩니다. 기기를 바꾸면 백업 파일로 옮기세요.

## 폴더 구조
- `www/` — 앱 본체(웹). 아이폰용으로 호스팅할 때도 이 폴더만 올리면 됩니다.
- `android/` — 안드로이드 앱 프로젝트 (Capacitor)
- `운동기록.apk` — 휴대폰에 설치할 안드로이드 앱

## 아이폰용 웹 (GitHub Pages)
주소: https://msjihyang.github.io/workout-log/
- 아이폰 Safari로 열고 공유 버튼 → "홈 화면에 추가"
- `www/` 를 고친 뒤 커밋하고 다시 배포:
```powershell
git push; npm run deploy
```

## 안드로이드 앱 다시 빌드
`www/` 를 고친 뒤:
```powershell
npm run apk
```
결과물: `android/app/build/outputs/apk/debug/app-debug.apk`
- 앱 ID: `com.workoutlog.app`
- 디버그 서명 SHA-1: `7D:90:BB:F3:3B:3C:0A:5B:65:A4:58:84:51:65:F2:F2:F9:B5:58:71` (이 PC의 `~/.android/debug.keystore`)

## 실행 (PC에서 테스트)
```powershell
npm run serve
```
브라우저에서 http://localhost:8080 접속. (파일을 더블클릭해서 열면 구글 로그인이 동작하지 않습니다.)

## 구글 캘린더 연동 설정 (한 번만)
1. https://console.cloud.google.com 에서 새 프로젝트 만들기
2. **API 및 서비스 → 라이브러리**에서 **Google Calendar API** 사용 설정
3. **OAuth 동의 화면**: 사용자 유형 "외부", 앱 이름 입력, 테스트 사용자에 본인 Gmail 추가
4. **사용자 인증 정보 → 사용자 인증 정보 만들기 → OAuth 클라이언트 ID**
   - 애플리케이션 유형: **웹 애플리케이션**
   - 승인된 JavaScript 원본: `http://localhost:8080` (나중에 배포하면 그 https 주소도 추가)
5. 안드로이드용 클라이언트도 하나 더 만들기: 유형 **Android**, 패키지 이름 `com.workoutlog.app`, SHA-1은 위 값
6. **웹 애플리케이션** 클라이언트 ID(`xxxx.apps.googleusercontent.com`)를 앱 **설정 탭**에 붙여넣고 "저장하고 연결" (안드로이드 앱에서도 웹 클라이언트 ID를 넣습니다)

- 캘린더 ID를 비워두면 기본 캘린더(primary)를 씁니다. 운동 전용 캘린더를 따로 쓰려면 구글 캘린더 설정의 "캘린더 ID"를 넣으세요.
- 구글 로그인 토큰은 1시간마다 만료됩니다. 상단 "구글 미연결" 배지를 누르면 다시 연결됩니다.

## 휴대폰에서 쓰려면
구글 로그인은 `https` 또는 `localhost`에서만 동작하므로, 휴대폰에서는 무료 정적 호스팅(GitHub Pages, Netlify, Cloudflare Pages 등)에 이 폴더를 올리고
그 주소를 4번의 "승인된 JavaScript 원본"에 추가하면 됩니다.
