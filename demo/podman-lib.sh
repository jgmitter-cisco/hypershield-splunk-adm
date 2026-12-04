# Shared by start-splunk.sh and appinspect.sh. Finds the podman command and makes sure its machine is running.
# Bash 3.2 compatible (the bash that ships with macOS).

find_podman() {
  local p
  for p in "$(command -v podman 2>/dev/null || true)" /opt/podman/bin/podman /opt/homebrew/bin/podman /usr/local/bin/podman; do
    if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; return 0; fi
  done
  return 1
}

need_podman() {
  PODMAN="$(find_podman)" || {
    echo "The podman command was not found. Looked in your PATH, /opt/podman/bin, /opt/homebrew/bin and /usr/local/bin." >&2
    if [ -d "/Applications/Podman Desktop.app" ]; then
      echo "Podman Desktop is installed, but the Podman engine it manages is not. Open Podman Desktop, install Podman" >&2
      echo "when it offers to, then open a new Terminal window and run this script again." >&2
    else
      echo "Install Podman from https://podman.io/docs/installation (or: brew install podman)," >&2
      echo "then open a new Terminal window and run this script again." >&2
    fi
    exit 1
  }
  echo "Using $PODMAN ($("$PODMAN" --version 2>/dev/null || echo 'version unknown'))"
  if "$PODMAN" info >/dev/null 2>&1; then return 0; fi
  if [ -z "$("$PODMAN" machine list --format '{{.Name}}' 2>/dev/null || true)" ]; then
    echo "Podman has no machine yet. Create one with enough memory for Splunk, then run this script again:" >&2
    echo "  $PODMAN machine init --cpus 4 --memory 6144 --disk-size 60" >&2
    echo "  $PODMAN machine start" >&2
    exit 1
  fi
  echo "The Podman machine is not running. Starting it..."
  "$PODMAN" machine start || true
  "$PODMAN" info >/dev/null 2>&1 || {
    echo "Podman still cannot reach its machine. Run '$PODMAN machine list', then start the machine" >&2
    echo "it shows (or start it in Podman Desktop) and run this script again." >&2
    exit 1
  }
}
