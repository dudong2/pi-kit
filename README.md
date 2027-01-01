# pi-kit

Pi 확장과 앞으로 추가할 리소스를 한곳에서 관리하는 저장소입니다.

| 확장 | 기능 |
| --- | --- |
| [pi-tiny](extensions/pi-tiny/) | 도구 호출과 결과를 접어 보는 간결한 트랜스크립트 |
| [pi-session-search](extensions/pi-session-search/) | `session_query`로 프로젝트별 세션과 도구 결과 검색 |
| [pi-btw](extensions/pi-btw/) | `/btw`로 현재 대화와 별개인 곁질문 열기 |
| [pi-delegate](extensions/pi-delegate/) | `/delegate` 명령이나 `delegate` 도구로 작업을 위임하고, 독립 작업은 병렬 실행 |
| [pi-lsp](extensions/pi-lsp/) | TypeScript/JavaScript, Python, Go, Java, C의 정의·참조·타입·구현체 탐색 |

## 설치

Pi 1.12 이상과 Node.js 22.19 이상이 필요합니다.

```sh
pi install git:github.com/dudong2/pi-kit
```

로컬 작업본을 설치하려면 저장소 루트에서 `npm ci`를 실행한 뒤 `pi install "$PWD"`를 사용합니다. Git 설치와 로컬 설치를 동시에 등록하지 마세요.

새 Pi를 시작하거나 열린 세션에서 `/reload`를 실행합니다. 이전에 개별 패키지나 `~/.pi/agent/extensions/`의 래퍼로 확장을 로드했다면, 중복 로딩을 막기 위해 그 등록도 해제합니다.

macOS에서 `pi-session-search`의 공용 로컬 MCP 서버를 사용하려면 다음을 추가로 실행합니다. 서버 없이도 로컬 인덱스를 사용할 수 있습니다.

```sh
node "$HOME/.pi/agent/git/github.com/dudong2/pi-kit/extensions/pi-session-search/src/cli.ts" setup --server-only
```

Pi 데이터 위치를 바꿨다면 `pi list`에 표시되는 설치 경로를 사용합니다. 로컬 작업본에서는 저장소 루트에서 `node extensions/pi-session-search/src/cli.ts setup --server-only`를 실행합니다.

`pi-lsp`는 이미 설치된 언어 서버와 런타임만 사용합니다. 조회에 필요한 도구가 없으면 설치 방법을 안내하고 자동으로 다운로드하지 않습니다. [언어별 설치 방법](extensions/pi-lsp/#설치)을 참고하세요.

## 개발

```sh
npm test
npm run typecheck
```

확장은 `extensions/<이름>/` 아래에 둡니다. 실제로 로딩할 진입점은 루트 `package.json`의 `pi.extensions`에 등록합니다. 스킬이나 테마를 추가할 때는 루트 `skills/` 또는 `themes/`와 해당 `pi` 매니페스트 항목을 사용합니다. 세션 원본, 검색 인덱스, 로컬 프로젝트 마커는 저장소에 넣지 않습니다.
