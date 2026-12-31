# pi-lsp

Pi에서 TypeScript/JavaScript, Python, Go 코드를 탐색하는 읽기 전용 도구입니다. 문자열 검색은 `grep`, 원문 확인은 `read`를 쓰고, 정의·참조·타입·구현체가 필요할 때만 `lsp`를 호출합니다. 실제 지원 기능은 각 서버가 제공하는 범위에 따릅니다.

## 설치

`pi-kit`과 함께 로드됩니다. macOS/Linux에서 파일 확장자에 맞는 서버를 찾아 실행합니다. 미설치 상태라면 **대화형 Pi에서 사용자 승인 후 해당 서버만 설치하고 원래 요청을 이어갑니다.** 비대화형 실행은 다운로드하지 않고 수동 설치 명령을 안내합니다.

| 언어 | 수동 설치 | 실행 파일 경로 재지정 |
| --- | --- | --- |
| TypeScript / JavaScript | `npm install -g --prefix ~/.local @vtsls/language-server@0.3.0` | `PI_LSP_VTSLS` |
| Python | `npm install -g --prefix ~/.local pyright@1.1.414` | `PI_LSP_PYRIGHT` |
| Go | `go install golang.org/x/tools/gopls@v0.25.0` | `PI_LSP_GOPLS` |

승인 설치 위치는 `${XDG_DATA_HOME:-$HOME/.local/share}/pi-lsp/bin`입니다. `~/.local/bin`, `PATH`, Go의 일반 설치 경로에 이미 있는 서버도 재사용합니다. 경로를 재지정하려면 환경 변수 값에 실행 파일의 절대 경로를 넣으세요. 서버는 신뢰된 프로젝트에서만 실행하며, 프로젝트 안에 서버를 설치하지 않습니다. Go 탐색에는 `PATH`에 Go가 필요하고, 고정된 `gopls` 버전을 승인 설치하려면 Go 1.27 이상이 필요합니다. 확장이 Go 자체를 설치하지는 않습니다.

## 호출

```js
lsp({ action: "definition", file: "src/auth.ts", line: 42, character: 15 })
lsp({ action: "references", file: "src/auth.ts", symbol: "AuthService.login" })
lsp({ action: "hover", file: "src/auth.ts", symbol: "AuthService" })
lsp({ action: "implementation", file: "src/auth.ts", symbol: "AuthProvider" })
lsp({ action: "document_symbols", file: "src/auth.ts" })
lsp({ action: "references", file: "app/auth.py", symbol: "login" })
lsp({ action: "definition", file: "internal/auth.go", line: 42, character: 15 })
```

줄·열은 1부터 시작하고 열은 UTF-16 기준입니다. `symbol`은 해당 파일에 선언된 정확한 이름 또는 `AuthService.login` 같은 한정 이름입니다. 동명이인이 있으면 좌표 후보를 반환하므로 `line`과 `character`로 다시 호출하세요. 사용하는 쪽의 토큰을 확인하려면 좌표를 전달합니다. 참조 결과는 선언 자체를 제외합니다. 결과는 최대 30건, 텍스트는 최대 8 KiB입니다.

## 실행 정책

- 일반 검색·읽기·편집은 서버를 띄우지 않습니다. `lsp`를 호출하면 언어와 프로젝트 루트가 같은 서버를 재사용하며, Pi 프로세스당 최대 3개를 유지합니다. 서버별로 마지막 요청 후 90초 유휴 또는 Pi 종료 때 닫습니다. `PI_LSP_IDLE_MS`로 1초~30분 범위에서 조정할 수 있습니다.
- **TS/JS:** Pi 작업 디렉터리 안의 `tsconfig.json` / `jsconfig.json` 선택은 tsserver가 담당합니다. 설정 파일이 없으면 열린 파일과 의존성으로 추론한 범위가 더 좁을 수 있습니다.
- **Python:** 가까운 Python 프로젝트 설정 또는 `.venv`가 있는 폴더를 루트로 잡습니다. `PI_LSP_PYTHON`, 루트의 `.venv/bin/python`, 활성 `VIRTUAL_ENV/bin/python` 순으로 실행 환경을 찾습니다. 가상환경은 설치된 라이브러리의 import와 타입을 해석하는 데 사용합니다. 첫 참조 검색은 Pyright의 소스 파일 탐색을 잠시 기다리며, 완료를 확인하지 못하면 결과가 불완전할 수 있다고 표시합니다. Pyright는 `implementation` 요청을 지원하지 않습니다.
- **Go:** Pi 작업 디렉터리 안의 상위 `go.work` 또는 가장 가까운 `go.mod`를 기준으로 서버를 나눕니다. `GOWORK=off`면 `go.work`는 루트 선택에 사용하지 않습니다. 빌드 태그, 의존성, 프로젝트가 요구하는 Go 버전은 Go 도구가 해석합니다.
- 요청 파일만 디스크에서 동기화하고 서버당 최근 파일 최대 8개를 열어 둡니다. 다른 파일 변경 후 결과가 오래됐다면 다음 요청에 `refresh: true`를 넣어 해당 서버만 재시작할 수 있습니다.
- 진단 결과를 수집하지 않습니다. `vtsls`는 진단 비활성화와 단일 tsserver, Pyright는 열린 파일 중심 및 타입 검사 규칙 완화, `gopls`는 저장 시 진단과 staticcheck 끄기를 요청합니다. 서버 내부 분석이나 초기 진단이 완전히 없어지는 것은 아닙니다. 포맷팅·코드 액션·완성·워크스페이스 심볼·호출 계층은 노출하지 않습니다.
