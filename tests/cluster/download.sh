# Downloads for the scripts that set up a test cluster, sourced. One 503 from
# GitHub used to fail the whole CI run (ADM-327). Test: tests/cluster/download.test.mjs.

# The wait before each further try, in seconds.
download_waits="2 5 10 20 40"

# download URL FILE: gets URL into FILE, trying again on a 5xx, 408 or 429
# answer and on a connection that fails. Any other answer fails at once. Always
# to a file: a pipe would hand on what came before the connection broke.
download() {
  download_try=0
  for download_wait in $download_waits last; do
    download_try=$((download_try + 1))
    # -q: not the settings of curl_tries_again, which would try each try again.
    if download_code=$(curl -q -sSL --connect-timeout 10 --max-time 300 -w '%{http_code}' -o "$2" "$1" 2>"$2.error"); then
      download_answer="answered $download_code"
    else
      download_code=none
      download_answer="gave no whole answer: $(tail -n 1 "$2.error")"
    fi
    rm -f "$2.error"
    case "$download_code" in
      2??) return 0 ;;
      none | 5?? | 408 | 429) ;;
      *) rm -f "$2"; echo "download failed: $1 $download_answer" >&2; return 1 ;;
    esac
    [ "$download_wait" != last ] || break
    echo "$1 $download_answer; trying again in $download_wait s" >&2
    sleep "$download_wait"
  done
  rm -f "$2"
  echo "download failed after $download_try tries: $1 $download_answer" >&2
  return 1
}

# curl_tries_again FOLDER: writes curl settings there for an installer that runs
# curl itself, started with CURL_HOME=FOLDER. curl waits 1, 2, 4, 8 and 16 s.
# It doesn't try again when a connection breaks half-way: its option for that
# also repeats a 404.
curl_tries_again() {
  cat > "$1/.curlrc" <<'CURLRC'
retry = 5
retry-connrefused
show-error
write-out = "%{onerror}%{stderr}download failed: %{url_effective} answered %{http_code}\n"
CURLRC
}

# pull_image IMAGE: `docker pull`, tried again whatever the reason, since Docker
# doesn't say which it was in a way a script can read.
pull_image() {
  for pull_wait in $download_waits last; do
    if docker pull --quiet "$1"; then return 0; fi
    [ "$pull_wait" != last ] || break
    echo "pulling $1 failed; trying again in $pull_wait s" >&2
    sleep "$pull_wait"
  done
  echo "pulling $1 failed for good" >&2
  return 1
}
