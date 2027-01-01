# pi-lsp

Pi에서 TypeScript/JavaScript, Python, Go, Java, C 코드를 탐색하는 읽기 전용 도구입니다. 문자열 검색은 `grep`, 원문 확인은 `read`를 쓰고, 정의·참조·타입·구현체가 필요할 때만 `lsp`를 호출합니다. 실제 지원 기능은 각 서버가 제공하는 범위에 따릅니다.

## 설치

`pi-lsp`는 서버나 런타임을 자동으로 다운로드하거나 설치하지 않습니다. macOS/Linux의 신뢰된 프로젝트에서 이미 설치된 도구를 사용합니다. 서버나 필수 런타임이 없어 조회할 수 없을 때만 설치 방법을 안내합니다. `.venv`나 C 빌드 설정처럼 분석 정확도를 높이는 프로젝트 설정은 기본 조회의 전제 조건이 아닙니다.

| 언어 | 수동 설치 | 경로 재지정 |
| --- | --- | --- |
| TypeScript / JavaScript | `npm install -g @vtsls/language-server` | `PI_LSP_VTSLS` (실행 파일) |
| Python | `npm install -g pyright` | `PI_LSP_PYRIGHT` (실행 파일) |
| Go | [Go 설치 안내](https://go.dev/doc/install)를 따른 뒤 `go install golang.org/x/tools/gopls@latest` | `PI_LSP_GOPLS` (실행 파일) |
| Java | [Eclipse JDT LS](https://download.eclipse.org/jdtls/milestones/?d)의 `.tar.gz`를 풀고 [호환 JDK](https://adoptium.net/temurin/releases/) 설치 | `PI_LSP_JDTLS_HOME` (`plugins/`와 `config_*`가 있는 디렉터리) |
| C (`.c`, `.h`) | [clangd 설치 안내](https://clangd.llvm.org/installation)를 따라 설치하고 `PATH`에 추가 | `PI_LSP_CLANGD` (실행 파일) |

경로를 직접 지정하지 않으면 서버는 Pi 프로세스의 `PATH`에서만 찾습니다. npm 전역 설치나 `go install` 후에도 서버를 찾지 못하면 해당 실행 파일이 있는 디렉터리를 `PATH`에 추가하세요. Go의 `GOBIN`이나 `GOPATH/bin`도 `PATH`에 포함되어야 합니다. `PI_LSP_*`로 재지정하려면 절대 경로를 사용하세요.

- **TS/JS와 Python:** `vtsls`와 `pyright`는 Node.js로 실행됩니다. Pyright의 기본 분석에는 Python 자체가 필요하지 않습니다. 프로젝트의 가상환경이나 설치된 라이브러리까지 정확히 반영하려면 해당 Python 환경을 사용하세요.
- **Go:** 프로젝트와 `gopls`가 요구하는 호환 Go를 사용하세요. `pi-lsp`가 실행한 `gopls`에서는 Go 툴체인 자동 다운로드를 끕니다.
- **Java:** 설치한 JDT LS에 맞는 JDK가 필요합니다. `PATH`의 `jdtls`가 자체적으로 JDK를 찾습니다. `PI_LSP_JDTLS_HOME`으로 압축 해제본을 직접 실행할 때는 `PI_LSP_JAVA`, `JAVA_HOME/bin/java`, `PATH` 순으로 Java 21 이상을 찾습니다.

## 호출

```js
lsp({ action: "definition", file: "src/auth.ts", line: 42, character: 15 })
lsp({ action: "references", file: "src/auth.ts", symbol: "AuthService.login" })
lsp({ action: "hover", file: "src/auth.ts", symbol: "AuthService" })
lsp({ action: "implementation", file: "src/auth.ts", symbol: "AuthProvider" })
lsp({ action: "document_symbols", file: "src/auth.ts" })
lsp({ action: "references", file: "app/auth.py", symbol: "login" })
lsp({ action: "definition", file: "internal/auth.go", line: 42, character: 15 })
lsp({ action: "document_symbols", file: "src/main/java/example/App.java" })
lsp({ action: "definition", file: "src/main.c", line: 12, character: 5 })
```

줄·열은 1부터 시작하고 열은 UTF-16 기준입니다. `symbol`은 해당 파일에 선언된 정확한 이름 또는 `AuthService.login` 같은 한정 이름입니다. 동명이인이 있으면 좌표 후보를 반환하므로 `line`과 `character`로 다시 호출하세요. 사용하는 쪽의 토큰을 확인하려면 좌표를 전달합니다. 참조 결과는 선언 자체를 제외합니다. 결과는 최대 30건, 텍스트는 최대 8 KiB입니다.

## 실행 정책

- 일반 검색·읽기·편집은 서버를 띄우지 않습니다. `lsp`를 호출하면 언어와 프로젝트 루트가 같은 서버를 재사용하며, Pi 프로세스당 최대 3개를 유지합니다. 서버별로 마지막 요청 후 90초 유휴 또는 Pi 종료 때 닫습니다. `PI_LSP_IDLE_MS`로 1초~30분 범위에서 조정할 수 있습니다.
- **TS/JS:** Pi 작업 디렉터리 안의 `tsconfig.json` / `jsconfig.json` 선택은 tsserver가 담당합니다. 설정 파일이 없으면 열린 파일과 의존성으로 추론한 범위가 더 좁을 수 있습니다.
- **Python:** 가까운 Python 프로젝트 설정 또는 `.venv`가 있는 폴더를 루트로 잡습니다. `PI_LSP_PYTHON`, 루트의 `.venv/bin/python`, 활성 `VIRTUAL_ENV/bin/python` 순으로 실행 환경을 찾습니다. 가상환경은 설치된 라이브러리의 import와 타입을 해석하는 데 사용합니다. 첫 참조 검색은 Pyright의 소스 파일 탐색을 잠시 기다리며, 완료를 확인하지 못하면 결과가 불완전할 수 있다고 표시합니다. Pyright는 `implementation` 요청을 지원하지 않습니다.
- **Go:** Pi 작업 디렉터리 안의 상위 `go.work` 또는 가장 가까운 `go.mod`를 기준으로 서버를 나눕니다. `GOWORK=off`면 `go.work`는 루트 선택에 사용하지 않습니다. 빌드 태그, 의존성, 프로젝트가 요구하는 Go 버전은 Go 도구가 해석합니다.
- **Java:** Pi 작업 디렉터리 안에서 Java 파일을 포함하는 상위 Maven/Gradle 프로젝트를 루트로 사용합니다. 프로젝트 인식에는 시간이 걸릴 수 있으며, 서버는 첫 조회에서 가져오기가 끝나기를 기다립니다. 서버마다 분리된 임시 Eclipse 워크스페이스를 사용합니다.
- **C:** `.c`와 C 헤더 `.h`를 `clangd`로 조회합니다. 기본 탐색에는 별도 컴파일러가 필요하지 않습니다. 프로젝트 전용 헤더·매크로를 찾지 못할 때는 빌드 도구가 만든 `compile_commands.json`이나 `compile_flags.txt`를 clangd가 읽을 수 있게 설정하세요. `pi-lsp`는 컴파일 데이터베이스를 생성하거나 빌드를 실행하지 않습니다.
- 요청 파일만 디스크에서 동기화하고 서버당 최근 파일 최대 8개를 열어 둡니다. 다른 파일 변경 후 결과가 오래됐다면 다음 요청에 `refresh: true`를 넣어 해당 서버만 재시작할 수 있습니다.
- 진단 결과를 수집하지 않습니다. `vtsls`는 진단 비활성화와 단일 tsserver, Pyright는 열린 파일 중심 및 타입 검사 규칙 완화, `gopls`는 저장 시 진단과 staticcheck 끄기를 요청합니다. 서버 내부 분석이나 초기 진단이 완전히 없어지는 것은 아닙니다. 포맷팅·코드 액션·완성·워크스페이스 심볼·호출 계층은 노출하지 않습니다.
