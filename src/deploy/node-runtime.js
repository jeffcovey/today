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
      previous_node_major="$current_node_major"
      if [ "$current_node_major" -ge ${major} ]; then
        echo "Node.js $(node --version) already installed (>= ${major} required)"
      else
        if [ "$current_node_major" -eq 0 ]; then
          echo "Installing Node.js ${major}.x..."
        else
          echo "Upgrading Node.js $(node --version) to ${major}.x..."
        fi
        if command -v apt-get &> /dev/null; then
          # Distro nodejs depends on libnode*, whose files NodeSource's
          # nodejs also ships, so dpkg refuses the install part way through.
          # Stop before touching apt and say what to remove.
          distro_libnode=""
          while read -r _want _ok state pkg; do
            if [ "$state" = installed ]; then
              distro_libnode="$distro_libnode $pkg"
            fi
          done <<< "$(dpkg-query -W -f='\${Status} \${Package}\\n' 'libnode*' 2>/dev/null || true)"
          if [ -n "$distro_libnode" ]; then
            echo "ERROR: The distribution's Node.js packages are installed (\${distro_libnode# }) and conflict with NodeSource Node.js ${major}. Remove them (apt-get remove nodejs 'libnode*'), or install Node.js ${major}+ manually, and rerun setup." >&2
            exit 1
          fi
          if ! { curl -fsSL https://deb.nodesource.com/setup_${major}.x | bash - && apt-get install -y nodejs; }; then
            echo "ERROR: Installing Node.js ${major}.x from NodeSource failed. Install Node.js ${major}+ manually and rerun setup." >&2
            exit 1
          fi
        elif command -v dnf &> /dev/null; then
          dnf module reset -y nodejs || true
          dnf module enable -y nodejs:${major} || true
          if rpm -q nodejs &> /dev/null; then
            dnf distro-sync -y nodejs
          else
            dnf install -y nodejs
          fi
        elif command -v pacman &> /dev/null; then
          # A full upgrade: Arch does not support partial upgrades (-Sy then -S).
          pacman -Syu --noconfirm nodejs npm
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
        if [ "$previous_node_major" -ne 0 ]; then
          echo "NOTE: Node.js was upgraded from major $previous_node_major. Deploy next: the deploy rebuilds native modules for the new Node, and services restarted before then may fail to load them."
        fi
      fi
      node --version
      npm --version
`;
}

/**
 * Shell command that installs production dependencies in deployPath and
 * rebuilds native addons (better-sqlite3, canvas, node-pty) when the Node
 * ABI differs from the one they were last built for. `npm install` does not
 * recompile addons whose versions are unchanged, so without this a server
 * whose Node was upgraded by setup would load addons built for the old Node
 * and crash with a NODE_MODULE_VERSION mismatch.
 */
export function npmInstallScript(deployPath) {
  const marker = 'node_modules/.today-node-abi';
  return `cd ${deployPath} && npm install --production && ` +
    'abi="$(node -p process.versions.modules)" && ' +
    `if [ "$(cat ${marker} 2>/dev/null)" != "$abi" ]; then ` +
    'echo "Rebuilding native modules for Node ABI $abi..." && npm rebuild && ' +
    `echo "$abi" > ${marker}; fi`;
}

/**
 * Install production dependencies on the server, rebuilding native addons
 * when the Node ABI changed. The script goes through sshScript, which
 * base64-encodes it: sshCmd puts the command in double quotes for the local
 * shell, which would expand its $(...) and $abi before ssh sends it.
 */
export function installDependencies(server, deployPath) {
  return server.sshScript(npmInstallScript(deployPath));
}
