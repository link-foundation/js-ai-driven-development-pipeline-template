#!/usr/bin/env bash
#
# Prove the release credentials can write before any expensive job runs.
#
# Principle 16 of the shared CI/CD best practices ("Prove You Can Publish
# Before You Build", issues #176 and #181). A non-empty secret proves nothing
# (an expired token is non-empty), and a login -- or a registry token
# endpoint -- proves authentication, not authorisation: auth.docker.io
# answers an anonymous pull,push request with 200 and silently narrows the
# grant to pull. The only form of the check that is not a guess is an
# attempted write: POST /v2/<repo>/blobs/uploads/ -> 202 opens an upload
# session; nothing is stored and no tag moves. The verdict rests on that 202
# alone. Cancelling the empty session (DELETE) is best-effort cleanup with its
# own observed status: Docker Hub may answer it 401 with a delete-scope
# challenge, which says nothing about push access.
#
# PREFLIGHT_MODE:
#   release -- push to main / manual instant release. A refused credential
#              fails the run here, before the matrix spends a minute.
#   report  -- pull requests, where a fork legitimately has no publishing
#              secrets. The same probes run and annotate, but never block.
#
# Rules each caller depends on (each is a defect if dropped):
#   1. Report every failure, not the first -- no probe aborts the script.
#   2. Report `unknown`, never a guess: a timeout or a 429 has not said the
#      credential is broken. Every configured target must verify in release
#      mode; an unknown answer blocks publication until a later successful probe.
#   3. Probe with a write, not a login.
#
# No set -e on purpose: rule 1 means one failed probe must not hide the rest.

set -u

MODE="${PREFLIGHT_MODE-report}"
case "$MODE" in
  release|report) ;;
  *) echo 'PREFLIGHT_MODE must be release or report' >&2; exit 2 ;;
esac
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
DOCKER_REGISTRY="${DOCKER_REGISTRY:-https://registry-1.docker.io}"
DOCKER_AUTH="${DOCKER_AUTH:-https://auth.docker.io}"
CURL_TIMEOUT="${PREFLIGHT_CURL_TIMEOUT:-15}"
NEWLINE=$'\n'

verified=0
n_fail=0
n_unknown=0
failures=''
unknowns=''

ok() {
  verified=$((verified + 1))
  printf '  PASS: %s\n' "$*"
}

bad() {
  n_fail=$((n_fail + 1))
  failures="${failures}${failures:+${NEWLINE}}$1"
  printf '  FAIL: %s\n' "$*"
}

unknown() {
  n_unknown=$((n_unknown + 1))
  unknowns="${unknowns}${unknowns:+${NEWLINE}}$1"
  printf '  UNKNOWN: %s\n' "$*"
}

# curl that separates the HTTP status from the body without temp files.
# Prints "body\nstatus"; a network failure yields an empty status, which the
# callers treat as unknown.
http() {
  local body
  body=$(curl -sS --max-time "$CURL_TIMEOUT" -o - -w "${NEWLINE}%{http_code}" "$@" 2>/dev/null)
  printf '%s\n%s' "${body%"${NEWLINE}"*}" "${body##*"$NEWLINE"}"
}

# Run package.json-relative JSON reads through node: the runtime is the one
# dependency a JS template guarantees, and no jq is needed.
node_read() {
  node -e "$@" 2>/dev/null
}

# Parse only a nonempty string field; never print response bodies to CI logs.
json_string() {
  node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const v=JSON.parse(d)[process.argv[1]];if(typeof v!=="string"||!v.trim())process.exit(1);process.stdout.write(v)}catch{process.exit(1)}})' "$1" 2>/dev/null
}

# The exchange answers 404 both for an unpublished package and for a package
# without a trusted publisher. The public package document tells them apart,
# so the failure names the maintainer action that fixes this repository.
explain_npm_exchange_404() {
  local package="$1" name repo secrets access status
  name=$(node -e 'process.stdout.write(decodeURIComponent(process.argv[1]))' "$package" 2>/dev/null)
  repo="${GITHUB_REPOSITORY:-this repository}"
  secrets="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-OWNER/REPO}/settings/secrets/actions"
  access="https://www.npmjs.com/package/${name}/access"
  status=$(http "$NPM_REGISTRY/$package")
  status="${status##*"$NEWLINE"}"
  case "$status" in
    404)
      bad "npm has no package ${name} yet, and npm configures trusted publishing only for published packages. Add an NPM_TOKEN repository secret (a short-lived granular token with Bypass 2FA where required and write access limited to the scope of ${name}) at ${secrets} for the first release, then add a trusted publisher for ${repo}, workflow release.yml, at ${access} with Allowed actions → npm publish and delete the secret"
      ;;
    200)
      bad "npm rejected the OIDC exchange for ${name} (404): add a trusted publisher for ${repo}, workflow release.yml, at ${access}"
      ;;
    *)
      bad "npm rejected the OIDC exchange for ${name} (404) and the package lookup answered ${status:-no status}: add a trusted publisher at ${access}, or an NPM_TOKEN repository secret at ${secrets} if the package was never published"
      ;;
  esac
}

check_npm_oidc() {
  local oidc_url="$1" request_token="${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}"
  local package response status payload jwt separator='?'
  if [ -z "$request_token" ]; then
    bad 'npm OIDC request token is missing'
    return 1
  fi
  package=$(node -e 'import("./scripts/js-paths.mjs").then(async p=>{const i=await import("./scripts/package-info.mjs");process.stdout.write(encodeURIComponent(i.readPackageInfo({jsRoot:p.parseJsRootConfig()}).name))}).catch(()=>process.exit(1))' 2>/dev/null)
  if [ -z "$package" ]; then
    bad 'npm OIDC package metadata could not be read'
    return 1
  fi
  [[ "$oidc_url" == *'?'* ]] && separator='&'
  response=$(http -H "Authorization: Bearer $request_token" "${oidc_url}${separator}audience=npm%3Aregistry.npmjs.org")
  status="${response##*"$NEWLINE"}"
  payload="${response%"${NEWLINE}"*}"
  if [ "$status" != '200' ]; then
    unknown "npm OIDC JWT request answered ${status:-no status}; publishing remains unverified"
    return 1
  fi
  jwt=$(printf '%s' "$payload" | json_string value)
  if [ -z "$jwt" ]; then
    bad 'npm OIDC JWT response is malformed'
    return 1
  fi
  response=$(http -X POST -H "Authorization: Bearer $jwt" \
    "$NPM_REGISTRY/-/npm/v1/oidc/token/exchange/package/$package")
  status="${response##*"$NEWLINE"}"
  payload="${response%"${NEWLINE}"*}"
  case "$status" in
    200 | 201)
      if printf '%s' "$payload" | json_string token >/dev/null; then
        ok 'npm OIDC identity and package mapping verified (returned token discarded)'
        echo '::notice title=npm direct-publish authorization unverified::Confirm Allowed actions → npm publish in the package trusted publisher settings.'
        if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
          echo 'npm direct-publish authorization remains unverified. Confirm **Allowed actions → npm publish** in the package trusted publisher settings.' >> "$GITHUB_STEP_SUMMARY"
        fi
        return 0
      else
        bad 'npm OIDC package exchange response is malformed'
      fi
      ;;
    404)
      if [ -n "${NPM_TOKEN:-}" ]; then
        printf '  SKIP: npm package exchange returned 404; checking the documented NPM_TOKEN bootstrap fallback\n'
      else
        explain_npm_exchange_404 "$package"
      fi
      ;;
    401 | 403)
      bad "npm OIDC package exchange rejected (${status}); check the trusted publisher configuration"
      ;;
    *)
      unknown "npm OIDC package exchange answered ${status:-no status}; publishing remains unverified"
      ;;
  esac
  return 1
}

check_npm() {
  local oidc_url="${ACTIONS_ID_TOKEN_REQUEST_URL:-}"
  local token="${NPM_TOKEN:-}"

  printf 'npm:\n'
  if [ -n "$oidc_url" ]; then
    if check_npm_oidc "$oidc_url"; then
      return 0
    fi
  elif [ -z "$token" ]; then
    unknown 'npm OIDC trusted publishing is not available (the job needs id-token: write)'
  fi

  if [ -z "$token" ]; then
    if [ -n "$oidc_url" ]; then
      printf '  SKIP: NPM_TOKEN is not set; OIDC trusted publishing is the publish path (NPM_TOKEN is the bootstrap fallback for a package npm does not have yet)\n'
    else
      bad 'npm has no publish path: ACTIONS_ID_TOKEN_REQUEST_URL is not set and NPM_TOKEN is not set'
    fi
    return 0
  fi

  local response status payload login
  response=$(http -H "Authorization: Bearer $token" "$NPM_REGISTRY/-/whoami")
  status="${response##*"$NEWLINE"}"
  payload="${response%"${NEWLINE}"*}"

  case "$status" in
    200)
      login=$(printf '%s' "$payload" | node_read 'let d="";process.stdin.on("data",(c)=>{d+=c});process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(d).username||""))}catch{process.stdout.write("")}})')
      if [ -z "$login" ]; then
        unknown 'npm whoami response is malformed; token remains unverified'
        return 0
      fi
      if node_read '
          const fs = require("fs");
          const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
          const maintainers = (pkg.maintainers || [])
            .map((entry) =>
              typeof entry === "string"
                ? entry.replace(/\s*<[^>]*>\s*$/, "").trim().toLowerCase()
                : entry && String(entry.name || "").trim().toLowerCase()
            )
            .filter(Boolean);
          const login = String(process.argv[1] || "").toLowerCase();
          process.exit(maintainers.length === 0 || maintainers.includes(login) ? 0 : 1);
        ' "$login"; then
        echo "bootstrap=true" >> "${GITHUB_OUTPUT:-/dev/null}"
        ok "npm accepted NPM_TOKEN (logged in as ${login})"
      else
        bad "npm accepted NPM_TOKEN, but account '${login}' is not a maintainer of this package -- the publish would fail"
      fi
      ;;
    401)
      bad 'npm rejected NPM_TOKEN (401 Unauthorized) -- the token is missing, invalid or expired'
      ;;
    '')
      unknown 'npm registry unreachable during the whoami probe'
      ;;
    *)
      unknown "npm registry answered ${status} to the whoami probe (no verdict on the token)"
      ;;
  esac

  return 0
}

# Resolve the Location of an opened upload session to an absolute URL, but
# only when it is a safe same-origin upload URL for this image: same scheme,
# host and port as DOCKER_REGISTRY, no userinfo, and a path under
# /v2/<image>/blobs/uploads/. Anything else is never sent the bearer token.
safe_upload_url() {
  printf '%s' "$2" | node -e '
    const location = require("node:fs").readFileSync(0,"utf8");
    const [registry, image] = process.argv.slice(1);
    try {
      if (!location || /[\s\x00-\x1f\x7f]/.test(location)) process.exit(1);
      const base = new URL(registry);
      const prefix = "/v2/" + image + "/blobs/uploads/";
      const url = new URL(location, new URL(prefix, base));
      const rest = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
      if (
        url.origin !== base.origin ||
        url.username || url.password || url.hash ||
        !/^[A-Za-z0-9._~%-]+$/.test(rest) ||
        /%2[fF]|%5[cC]|^\.\.?$/.test(rest)
      ) process.exit(1);
      process.stdout.write(url.href);
    } catch {
      process.exit(1);
    }
  ' "$DOCKER_REGISTRY" "$1" 2>/dev/null
}

# Best-effort cancellation of the empty upload session. Its outcome is
# reported on its own line and never changes the write verdict; neither the
# token nor the Location (which carries upload state) is ever printed.
cancel_docker_upload() {
  local image="$1" location="$2" registry_token="$3" upload_url cancel_status
  if [ -z "$location" ]; then
    printf '  CLEANUP: not attempted -- the write probe returned no upload Location; the empty session expires on the registry\n'
    return 0
  fi
  if ! upload_url=$(safe_upload_url "$image" "$location") || [ -z "$upload_url" ]; then
    printf '  CLEANUP: not attempted -- the upload Location is not a same-origin upload URL for %s; the empty session expires on the registry\n' "$image"
    return 0
  fi
  cancel_status=$(curl -sS --max-time "$CURL_TIMEOUT" -o /dev/null -w '%{http_code}' \
    -X DELETE -H "Authorization: Bearer $registry_token" "$upload_url" 2>/dev/null)
  case "$cancel_status" in
    2??)
      printf '  CLEANUP: upload session cancelled (%s)\n' "$cancel_status"
      ;;
    '' | 000)
      printf '  CLEANUP: cancellation got no answer; the empty session was not confirmed cancelled and expires on the registry (no verdict on the credential)\n'
      ;;
    *)
      printf '  CLEANUP: registry answered %s to the cancellation; the empty session was not cancelled and expires on the registry (no blob was stored; push access is decided by the 202 above)\n' "$cancel_status"
      ;;
  esac
  return 0
}

check_docker_hub() {
  local image="${DOCKERHUB_IMAGE:-}"
  local username="${DOCKERHUB_USERNAME:-}"
  local token="${DOCKERHUB_TOKEN:-}"

  printf 'Docker Hub:\n'

  if [ -z "$image" ]; then
    printf '  SKIP: DOCKERHUB_IMAGE is not set -- Docker publishing is disabled (scripts/check-docker-publish.mjs)\n'
    return 0
  fi

  # The image is interpolated into the token scope and the registry path, so
  # only an OCI repository name keeps the grant scoped to this one image.
  local name_component='[a-z0-9]+((\.|_|__|-+)[a-z0-9]+)*'
  if ! [[ "$image" =~ ^${name_component}(/${name_component})*$ ]]; then
    bad "DOCKERHUB_IMAGE is not a repository name (lowercase path components, no tag or digest) -- docker-publish would fail"
    return 0
  fi

  if [ -z "$username" ] || [ -z "$token" ]; then
    bad "DOCKERHUB_IMAGE is set (${image}) but DOCKERHUB_USERNAME or DOCKERHUB_TOKEN is missing -- docker-publish would fail at login"
    return 0
  fi

  # The token request below is only a means to the write probe: as measured in
  # issue #181 the endpoint hands out 200 + a token for any scope without
  # proving the scope can be granted, so its answer proves nothing.
  local auth_body payload registry_token
  auth_body=$(http -u "$username:$token" \
    "$DOCKER_AUTH/token?service=registry.docker.io&scope=repository:${image}:pull,push")
  case "${auth_body##*"$NEWLINE"}" in
    401)
      bad "Docker Hub rejected credentials for ${image} (401). Check DOCKERHUB_USERNAME and DOCKERHUB_TOKEN"
      return 0 ;;
    200) ;;
    *)
      unknown "Docker Hub token endpoint unavailable for ${image}"
      return 0 ;;
  esac
  payload="${auth_body%"${NEWLINE}"*}"
  registry_token=$(printf '%s' "$payload" | node_read 'let d="";process.stdin.on("data",(c)=>{d+=c});process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(d).token||""))}catch{process.stdout.write("")}})')
  if [ -z "$registry_token" ]; then
    unknown 'Docker Hub auth endpoint did not return a usable token'
    return 0
  fi

  local headers status location
  headers=$(curl -sS --max-time "$CURL_TIMEOUT" -D - -o /dev/null \
    -X POST -H "Authorization: Bearer $registry_token" \
    "$DOCKER_REGISTRY/v2/${image}/blobs/uploads/" 2>/dev/null)
  if [ -z "$headers" ]; then
    unknown 'Docker Hub registry unreachable during the write probe'
    return 0
  fi
  # Proxies and informational responses can precede the registry headers.
  status=''
  location=''
  local line locations=0
  while IFS= read -r line; do
    line=${line%$'\r'}
    if [[ "$line" =~ ^HTTP/[0-9.]+[[:space:]]+([0-9]{3}) ]]; then
      status=${BASH_REMATCH[1]}
      location=''
      locations=0
    elif [[ "$line" =~ ^[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*(.*)$ ]]; then
      locations=$((locations + 1))
      location=${BASH_REMATCH[1]}
      location=${location%"${location##*[![:blank:]]}"}
    fi
  done <<< "$headers"
  if [ "$locations" -ne 1 ]; then location=''; fi

  case "$status" in
    202)
      ok "Docker Hub accepted a blob-upload write for ${image} (202)"
      cancel_docker_upload "$image" "$location" "$registry_token"
      ;;
    401 | 403)
      bad "Docker Hub refused the write for ${image} (${status}) -- the token cannot push this repository"
      ;;
    404)
      bad "Docker Hub reports ${image} as unknown (404) -- check DOCKERHUB_IMAGE and DOCKERHUB_USERNAME"
      ;;
    429)
      unknown 'Docker Hub rate-limited the write probe (429)'
      ;;
    *)
      unknown "Docker Hub answered ${status:-no status} to the write probe (no verdict on the credential)"
      ;;
  esac

  return 0
}

emit_annotations() {
  local level="$1" list="$2"
  [ -n "$list" ] || return 0
  printf '%s\n' "$list" | while IFS= read -r line; do
    [ -n "$line" ] && printf '::%s::release-preflight: %s\n' "$level" "$line"
  done
}

append_summary() {
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  {
    printf '### Release preflight (%s mode)\n\n' "$MODE"
    printf '| verdict | count |\n| --- | --- |\n'
    printf '| verified | %d |\n' "$verified"
    printf '| failed | %d |\n' "$n_fail"
    printf '| unknown | %d |\n' "$n_unknown"
    if [ -n "$failures" ]; then
      printf '\n**Failed**\n\n'
      printf '%s\n' "$failures" | while IFS= read -r line; do
        [ -n "$line" ] && printf -- '- %s\n' "$line"
      done
    fi
    if [ -n "$unknowns" ]; then
      printf '\n**Unknown** (no verdict -- a probe that did not answer has not said the credential is broken)\n\n'
      printf '%s\n' "$unknowns" | while IFS= read -r line; do
        [ -n "$line" ] && printf -- '- %s\n' "$line"
      done
    fi
  } >> "$GITHUB_STEP_SUMMARY"
}

if [ "$MODE" = release ] && [ -n "${GITHUB_REPOSITORY:-}" ] && ! node scripts/check-release-identity.mjs; then
  bad 'Update package name, changesets and repository metadata before configuring a trusted publisher'
else
  check_npm
fi
check_docker_hub

printf '\nRelease preflight: %d verified, %d failed, %d unknown\n' \
  "$verified" "$n_fail" "$n_unknown"

if [ "$n_fail" -gt 0 ]; then
  if [ "$MODE" = 'release' ]; then
    emit_annotations error "$failures"
    append_summary failed
    printf '::error::release-preflight: refusing to release with %d refused credential(s)\n' "$n_fail"
    exit 1
  fi
  emit_annotations warning "$failures"
  append_summary failed
  printf 'Report mode: the failures above are advisory -- pull requests may come from forks without publishing secrets.\n'
  exit 0
fi

if [ "$verified" -eq 0 ] || [ "$n_unknown" -gt 0 ]; then
  # Every configured target must verify, even when another target succeeds.
  if [ "$MODE" = 'release' ]; then
    [ "$verified" -ne 0 ] || printf "verified nothing\n"
    emit_annotations warning "$unknowns"
    append_summary unverified
    printf '::error::release-preflight: not all configured targets verified (%d unknown) -- refusing to release on an unproven credential set\n' "$n_unknown"
    exit 1
  fi
  emit_annotations warning "$unknowns"
  append_summary unverified
  printf 'Report mode: some credentials remain unverified -- advisory only.\n'
  exit 0
fi

append_summary passed
exit 0
