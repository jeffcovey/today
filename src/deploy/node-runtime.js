/**
 * Node.js runtime install step for server setup.
 *
 * Every SSH provider's setup script includes this shell fragment. It
 * installs Node.js when it is missing, upgrades it when the installed
 * major version is below what package.json requires, and fails setup with
 * a clear message when it still can't get a new enough Node. Setup must
 * not report success on a server that is left on an unsupported Node.
 */

/** Minimum Node.js major version (matches `engines.node` in package.json). */
export const NODE_MAJOR = 22;

/**
 * Shell fragment that ensures Node.js >= NODE_MAJOR is installed.
 * Meant to run under `set -e` as root on the target server.
 */
export function nodeInstallScript() {
  const major = NODE_MAJOR;
  return `
      today_node_major() {
        local v
        v="$(node --version 2>/dev/null || true)"
        v="\${v#v}"
        v="\${v%%.*}"
        case "$v" in
          ''|*[!0-9]*) echo 0 ;;
          *) echo "$v" ;;
        esac
      }

      current_node_major="$(today_node_major)"
      if [ "$current_node_major" -ge ${major} ]; then
        echo "Node.js $(node --version) already installed (>= ${major} required)"
      else
        if [ "$current_node_major" -eq 0 ]; then
          echo "Installing Node.js ${major}.x..."
        else
          echo "Upgrading Node.js $(node --version) to ${major}.x..."
        fi
        if command -v apt-get &> /dev/null; then
          curl -fsSL https://deb.nodesource.com/setup_${major}.x | bash -
          apt-get install -y nodejs
        elif command -v dnf &> /dev/null; then
          dnf module reset -y nodejs || true
          dnf module enable -y nodejs:${major} || true
          if rpm -q nodejs &> /dev/null; then
            dnf distro-sync -y nodejs
          else
            dnf install -y nodejs
          fi
        elif command -v pacman &> /dev/null; then
          pacman -S --noconfirm nodejs npm
        elif command -v apk &> /dev/null; then
          apk add --upgrade nodejs npm
        else
          echo "ERROR: Could not install Node.js automatically; install Node.js ${major} or newer and rerun setup." >&2
          exit 1
        fi

        current_node_major="$(today_node_major)"
        if [ "$current_node_major" -lt ${major} ]; then
          echo "ERROR: Node.js ${major} or newer is required, but this server has $(node --version 2>/dev/null || echo 'no Node.js') after the install step. Install Node.js ${major}+ manually and rerun setup." >&2
          exit 1
        fi
      fi
      node --version
      npm --version
`;
}
