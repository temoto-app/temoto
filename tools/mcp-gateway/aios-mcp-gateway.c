/*
 * aios-mcp-gateway: the stdio <-> Unix socket relay the agent CLI starts as its MCP server (ARCHITECTURE 7.6, TODO 1378).
 *
 * It knows nothing about MCP. It reads two environment variables written into the 0600 MCP config by main,
 *   AIOS_SOCKET  the path of main's gateway socket (<userData>/run/gw.sock, owner-only)
 *   AIOS_TOKEN   the session token main issued for this session
 * connects, writes one hello line `{"relay":1,"token":"<token>"}\n`, and from then on copies bytes both ways:
 * stdin -> socket and socket -> stdout. The MCP server itself (tool list, schemas, the permission prompt answer)
 * runs in main (src/gateway/index.ts, hosted by src/main/approval/server.ts).
 *
 * Why a separate native binary instead of the app's own executable run as Node: so that the distributed build can turn off
 * Electron's `RunAsNode` fuse. With that fuse on, any process of the same user could run arbitrary JS under the app's signing
 * identity (and read its keychain items without a prompt; wave 115 bundle F, spikes/41-run-as-node-keychain).
 * This binary runs no code it is given: it only relays bytes, so signing it with the app's identity grants nothing.
 *
 * Exit codes: 0 when either side closes normally (including the CLI closing stdin before main said anything), 2 for missing /
 * malformed environment, 3 when main cannot be reached or closes before sending anything while stdin is still open (a refused token,
 * or aios quitting), 4 for an I/O error while relaying. Messages go to stderr (the CLI keeps them in its MCP log); the token is never printed.
 *
 * POSIX only (macOS; it also builds on Linux). The Windows version (TODO 899) needs a named-pipe twin of `connect_main`.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

enum { EXIT_USAGE = 2, EXIT_CONNECT = 3, EXIT_IO = 4 };

/* Tokens main issues are 64 hex characters; accept a little more, but only characters that need no JSON escaping. */
static int token_ok(const char *token) {
  size_t n = strlen(token);
  if (n == 0 || n > 256) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = token[i];
    int ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_';
    if (!ok) return 0;
  }
  return 1;
}

/*
 * The ends the CLI hands us (stdin / stdout) may be non-blocking: O_NONBLOCK lives on the shared open file description, so a backend
 * that set it for its own side of the pipe sets it for ours too. We must not clear it (that would change the parent's end), so a
 * write that would block waits with poll(POLLOUT) and goes on, and a read that would block is ignored until the next poll.
 */
static int would_block(int err) { return err == EAGAIN || err == EWOULDBLOCK; }

/* Waits until fd is writable. POLLERR / POLLHUP are left to the next write, which reports the error. -1 only for POLLNVAL / poll errors. */
static int wait_writable(int fd) {
  struct pollfd p;
  p.fd = fd;
  p.events = POLLOUT;
  for (;;) {
    p.revents = 0;
    int r = poll(&p, 1, -1);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if ((p.revents & POLLNVAL) != 0) {
      errno = EBADF;
      return -1;
    }
    return 0;
  }
}

static int write_all(int fd, const char *buf, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, buf, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (would_block(errno)) {
        if (wait_writable(fd) != 0) return -1;
        continue;
      }
      return -1;
    }
    buf += n;
    len -= (size_t)n;
  }
  return 0;
}

/*
 * After connect() returned EINTR the connection goes on asynchronously; calling connect() again would fail with EALREADY / EISCONN.
 * Wait for it to finish and read its result instead.
 */
static int finish_connect(int fd) {
  if (wait_writable(fd) != 0) return -1;
  int err = 0;
  socklen_t len = sizeof err;
  if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0) return -1;
  if (err != 0) {
    errno = err;
    return -1;
  }
  return 0;
}

static int connect_main(const char *path) {
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof addr.sun_path) {
    fprintf(stderr, "aios-mcp-gateway: AIOS_SOCKET is too long for a Unix socket path\n");
    return -EXIT_USAGE;
  }
  memcpy(addr.sun_path, path, strlen(path) + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    fprintf(stderr, "aios-mcp-gateway: socket: %s\n", strerror(errno));
    return -EXIT_CONNECT;
  }
  if (connect(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
    int ok = (errno == EINTR || errno == EINPROGRESS) && finish_connect(fd) == 0;
    if (!ok) {
      fprintf(stderr, "aios-mcp-gateway: aios is not reachable: %s\n", strerror(errno));
      close(fd);
      return -EXIT_CONNECT;
    }
  }
  return fd;
}

int main(void) {
  /* A closed peer must surface as a write error, not kill the process silently. */
  signal(SIGPIPE, SIG_IGN);

  /*
   * A standard descriptor the parent left closed would be reused by socket() below, and the relay would then read its own connection
   * as stdin. Fill each closed one with /dev/null (open returns the lowest free descriptor, which is that one): a closed stdin then
   * reads as end of input.
   */
  for (int fd = 0; fd <= 2; fd++) {
    if (fcntl(fd, F_GETFD) >= 0 || errno != EBADF) continue;
    int opened = open("/dev/null", O_RDWR);
    if (opened != fd) return EXIT_IO;
  }

  const char *path = getenv("AIOS_SOCKET");
  const char *token = getenv("AIOS_TOKEN");
  if (path == NULL || path[0] == '\0' || token == NULL || !token_ok(token)) {
    fprintf(stderr, "aios-mcp-gateway: AIOS_SOCKET and AIOS_TOKEN must be set (this program is started by aios, not by hand)\n");
    return EXIT_USAGE;
  }

  int sock = connect_main(path);
  if (sock < 0) return -sock;

  char hello[320];
  int len = snprintf(hello, sizeof hello, "{\"relay\":1,\"token\":\"%s\"}\n", token);
  if (len < 0 || (size_t)len >= sizeof hello || write_all(sock, hello, (size_t)len) != 0) {
    fprintf(stderr, "aios-mcp-gateway: could not send the hello line\n");
    return EXIT_IO;
  }

  struct pollfd fds[2];
  fds[0].fd = STDIN_FILENO;
  fds[0].events = POLLIN;
  fds[1].fd = sock;
  fds[1].events = POLLIN;
  static char buf[64 * 1024];
  size_t received = 0;
  int stdin_closed = 0;

  for (;;) {
    fds[0].revents = 0;
    fds[1].revents = 0;
    int ready = poll(fds, 2, -1);
    if (ready < 0) {
      if (errno == EINTR) continue;
      fprintf(stderr, "aios-mcp-gateway: poll: %s\n", strerror(errno));
      return EXIT_IO;
    }
    if (fds[0].fd >= 0 && (fds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) != 0) {
      ssize_t n = (fds[0].revents & POLLNVAL) != 0 ? 0 : read(STDIN_FILENO, buf, sizeof buf);
      if (n < 0 && (errno == EINTR || would_block(errno))) continue;
      if (n <= 0) {
        /* The CLI closed our stdin: tell main no more requests come, then wait for main to close its side. */
        fds[0].fd = -1;
        stdin_closed = 1;
        shutdown(sock, SHUT_WR);
      } else if (write_all(sock, buf, (size_t)n) != 0) {
        fprintf(stderr, "aios-mcp-gateway: aios closed the connection\n");
        return EXIT_IO;
      }
    }
    if ((fds[1].revents & POLLNVAL) != 0) {
      fprintf(stderr, "aios-mcp-gateway: the connection to aios is no longer valid\n");
      return EXIT_IO;
    }
    if ((fds[1].revents & (POLLIN | POLLHUP | POLLERR)) != 0) {
      ssize_t n = read(sock, buf, sizeof buf);
      if (n < 0 && (errno == EINTR || would_block(errno))) continue;
      if (n < 0) {
        fprintf(stderr, "aios-mcp-gateway: read: %s\n", strerror(errno));
        return EXIT_IO;
      }
      if (n == 0) {
        if (received == 0 && !stdin_closed) {
          /*
           * main closed before sending a byte while the CLI still had our stdin open. main does that when it refuses the hello (an
           * unknown or revoked session token) and when it is shutting down; this side cannot tell which.
           */
          fprintf(stderr, "aios-mcp-gateway: aios closed the connection before answering (refused session token, or aios is quitting)\n");
          return EXIT_CONNECT;
        }
        return 0;
      }
      received += (size_t)n;
      if (write_all(STDOUT_FILENO, buf, (size_t)n) != 0) return EXIT_IO;
    }
  }
}
