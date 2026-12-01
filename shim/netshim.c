// netshim: per-simulator network control for apps in the iOS Simulator.
//
// Simulator Tools loads this library only into apps of ONE simulator (through
// DYLD_INSERT_LIBRARIES set inside that simulator's launchd). It never touches
// the Mac's own network or other simulators.
//
// The server writes the simulator's current mode to a small file:
//   wifi                  TCP goes through the local relay at full speed
//   5g / lte / 3g / weak  TCP goes through the local relay, which adds delay
//                         and limits speed (and can drop connections live)
//   offline               DNS lookups and new connections fail the way they
//                         do on a phone with no network
// Servers on the Mac itself (localhost, 127.0.0.1) count as "the internet"
// too: a real phone can't reach them, and a local dev backend is exactly what
// should go offline or slow down. Only the relay's own port is left alone.
//
// If the relay is not running, connections go out directly, so apps keep
// working even when Simulator Tools is closed.

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

#ifndef IP_BOUND_IF
#define IP_BOUND_IF 25
#endif
#ifndef IPV6_BOUND_IF
#define IPV6_BOUND_IF 125
#endif

#define DYLD_INTERPOSE(_replacement, _replacee)                                              \
  __attribute__((used)) static struct {                                                      \
    const void *replacement;                                                                 \
    const void *replacee;                                                                    \
  } _interpose_##_replacee __attribute__((section("__DATA,__interpose"))) = {                \
      (const void *)(unsigned long)&_replacement, (const void *)(unsigned long)&_replacee};

enum { MODE_WIFI = 0, MODE_SLOW, MODE_OFFLINE };

static int g_enabled;
static int g_relay_port;
static char g_mode_file[1024];
static char g_udid[64];

__attribute__((constructor)) static void netshim_init(void) {
  const char *file = getenv("SIMTOOLS_MODE_FILE");
  const char *udid = getenv("SIMTOOLS_UDID");
  const char *port = getenv("SIMTOOLS_RELAY_PORT");
  if (!file || !udid || !port) return;
  int p = atoi(port);
  if (p <= 0 || p > 65535 || strlen(file) >= sizeof g_mode_file || strlen(udid) >= sizeof g_udid) return;
  strlcpy(g_mode_file, file, sizeof g_mode_file);
  strlcpy(g_udid, udid, sizeof g_udid);
  g_relay_port = p;
  g_enabled = 1;
}

// ---------------------------------------------------------------- mode file

static pthread_mutex_t g_mode_lock = PTHREAD_MUTEX_INITIALIZER;
static struct timespec g_mode_mtime;
static off_t g_mode_size = -1;
static int g_mode = MODE_WIFI;

static int current_mode(void) {
  struct stat st;
  if (!g_enabled || stat(g_mode_file, &st) != 0) return MODE_WIFI;
  pthread_mutex_lock(&g_mode_lock);
  if (st.st_size != g_mode_size || st.st_mtimespec.tv_sec != g_mode_mtime.tv_sec ||
      st.st_mtimespec.tv_nsec != g_mode_mtime.tv_nsec) {
    char buf[32] = {0};
    int fd = open(g_mode_file, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
      ssize_t n = read(fd, buf, sizeof buf - 1);
      close(fd);
      if (n > 0) {
        buf[n] = 0;
        buf[strcspn(buf, " \r\n\t")] = 0;
        g_mode = !strcmp(buf, "offline") ? MODE_OFFLINE : !strcmp(buf, "wifi") ? MODE_WIFI : MODE_SLOW;
      }
    }
    g_mode_mtime = st.st_mtimespec;
    g_mode_size = st.st_size;
  }
  int mode = g_mode;
  pthread_mutex_unlock(&g_mode_lock);
  return mode;
}

// ---------------------------------------------------------------- helpers

static int is_inet(const struct sockaddr *sa, socklen_t len) {
  if (!sa) return 0;
  if (sa->sa_family == AF_INET) return len >= (socklen_t)sizeof(struct sockaddr_in);
  if (sa->sa_family == AF_INET6) return len >= (socklen_t)sizeof(struct sockaddr_in6);
  return 0;
}

static int is_loopback(const struct sockaddr *sa) {
  if (sa->sa_family == AF_INET) {
    uint32_t a = ntohl(((const struct sockaddr_in *)sa)->sin_addr.s_addr);
    return (a >> 24) == 127 || a == 0;
  }
  const struct in6_addr *a = &((const struct sockaddr_in6 *)sa)->sin6_addr;
  if (IN6_IS_ADDR_LOOPBACK(a) || IN6_IS_ADDR_UNSPECIFIED(a)) return 1;
  if (IN6_IS_ADDR_V4MAPPED(a)) return a->s6_addr[12] == 127;
  return 0;
}

// The only destination always left alone: the relay itself.
static int is_relay(const struct sockaddr *sa) {
  int port = sa->sa_family == AF_INET ? ntohs(((const struct sockaddr_in *)sa)->sin_port)
                                      : ntohs(((const struct sockaddr_in6 *)sa)->sin6_port);
  return port == g_relay_port && is_loopback(sa);
}

static int is_stream(int fd) {
  int type = 0;
  socklen_t len = sizeof type;
  return getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &len) == 0 && type == SOCK_STREAM;
}

// Original destinations of relayed sockets, so getpeername() still reports them.
#define MAX_TRACKED_FD 4096
typedef struct {
  socklen_t len;
  struct sockaddr_storage addr;
} peer_t;
static peer_t g_peers[MAX_TRACKED_FD];

static void remember_peer(int fd, const struct sockaddr *sa) {
  if (fd < 0 || fd >= MAX_TRACKED_FD) return;
  socklen_t len = sa->sa_family == AF_INET ? sizeof(struct sockaddr_in) : sizeof(struct sockaddr_in6);
  memcpy(&g_peers[fd].addr, sa, len);
  g_peers[fd].len = len;
}

static void forget_peer(int fd) {
  if (fd >= 0 && fd < MAX_TRACKED_FD) g_peers[fd].len = 0;
}

static int send_all(int fd, const char *p, size_t n) {
  while (n) {
    ssize_t w = send(fd, p, n, 0);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

// Put a brand-new socket on fd (a socket can't be reused after a failed connect).
static int fresh_socket(int fd, int family, int fl, int fdflags) {
  int s = socket(family, SOCK_STREAM, IPPROTO_TCP);
  if (s < 0) return -1;
  if (dup2(s, fd) < 0) {
    close(s);
    return -1;
  }
  close(s);
  fcntl(fd, F_SETFL, fl);
  fcntl(fd, F_SETFD, fdflags);
  return 0;
}

// Connects fd to the local relay and tells it the real destination.
// Returns 1 when handled (result in *ret), 0 when the relay is unavailable and
// the caller should connect directly (fd has been replaced by a fresh socket).
static int via_relay(int fd, const struct sockaddr *dst, int *ret) {
  char ip[INET6_ADDRSTRLEN];
  int port;
  struct sockaddr_storage relay;
  socklen_t relay_len;
  memset(&relay, 0, sizeof relay);

  if (dst->sa_family == AF_INET) {
    const struct sockaddr_in *d = (const struct sockaddr_in *)dst;
    inet_ntop(AF_INET, &d->sin_addr, ip, sizeof ip);
    port = ntohs(d->sin_port);
    struct sockaddr_in *r = (struct sockaddr_in *)&relay;
    r->sin_len = sizeof *r;
    r->sin_family = AF_INET;
    r->sin_port = htons((uint16_t)g_relay_port);
    r->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    relay_len = sizeof *r;
  } else {
    const struct sockaddr_in6 *d = (const struct sockaddr_in6 *)dst;
    inet_ntop(AF_INET6, &d->sin6_addr, ip, sizeof ip);
    port = ntohs(d->sin6_port);
    struct sockaddr_in6 *r = (struct sockaddr_in6 *)&relay;
    r->sin6_len = sizeof *r;
    r->sin6_family = AF_INET6;
    r->sin6_port = htons((uint16_t)g_relay_port);
    r->sin6_addr = in6addr_loopback;
    relay_len = sizeof *r;
  }

  int fl = fcntl(fd, F_GETFL);
  int fdflags = fcntl(fd, F_GETFD);
  // A socket pinned to Wi-Fi/Ethernet can't reach loopback, so unpin it.
  unsigned int any = 0;
  if (dst->sa_family == AF_INET) setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &any, sizeof any);
  else setsockopt(fd, IPPROTO_IPV6, IPV6_BOUND_IF, &any, sizeof any);

  // Connecting to loopback is instant, so do it blocking, then send the header.
  if (fl & O_NONBLOCK) fcntl(fd, F_SETFL, fl & ~O_NONBLOCK);
  int rc = connect(fd, (struct sockaddr *)&relay, relay_len);
  if (rc == 0) {
    char header[160];
    int n = snprintf(header, sizeof header, "SIMTOOLS/1 %s %s %d\n", g_udid, ip, port);
    rc = send_all(fd, header, (size_t)n);
  }
  if (rc != 0) {
    int err = errno;
    if (fresh_socket(fd, dst->sa_family, fl, fdflags) != 0) {
      errno = err;
      *ret = -1;
      return 1;
    }
    return 0;
  }
  fcntl(fd, F_SETFL, fl);
  remember_peer(fd, dst);
  if (fl & O_NONBLOCK) {
    errno = EINPROGRESS;
    *ret = -1;
  } else {
    *ret = 0;
  }
  return 1;
}

// ---------------------------------------------------------------- interposed calls

static int netshim_connect(int fd, const struct sockaddr *addr, socklen_t len) {
  forget_peer(fd);
  if (!g_enabled || !is_inet(addr, len) || is_relay(addr)) return connect(fd, addr, len);
  if (current_mode() == MODE_OFFLINE) {
    errno = ENETUNREACH;
    return -1;
  }
  if (!is_stream(fd)) return connect(fd, addr, len);
  int ret;
  if (via_relay(fd, addr, &ret)) return ret;
  return connect(fd, addr, len);
}
DYLD_INTERPOSE(netshim_connect, connect)

static int netshim_connectx(int fd, const sa_endpoints_t *ep, sae_associd_t aid, unsigned int flags,
                            const struct iovec *iov, unsigned int iovcnt, size_t *len, sae_connid_t *cid) {
  forget_peer(fd);
  const struct sockaddr *dst = ep ? ep->sae_dstaddr : NULL;
  if (!g_enabled || !is_inet(dst, ep ? ep->sae_dstaddrlen : 0) || is_relay(dst)) {
    return connectx(fd, ep, aid, flags, iov, iovcnt, len, cid);
  }
  if (current_mode() == MODE_OFFLINE) {
    errno = ENETUNREACH;
    return -1;
  }
  if (!is_stream(fd)) return connectx(fd, ep, aid, flags, iov, iovcnt, len, cid);
  int ret;
  if (!via_relay(fd, dst, &ret)) return connectx(fd, ep, aid, flags, iov, iovcnt, len, cid);
  if (ret != 0 && errno != EINPROGRESS) return ret;
  int err = errno;
  if (len) *len = 0;
  if (iov && iovcnt) {
    ssize_t w = writev(fd, iov, (int)iovcnt);
    if (len && w > 0) *len = (size_t)w;
  }
  errno = err;
  return ret;
}
DYLD_INTERPOSE(netshim_connectx, connectx)

static int is_local_name(const char *node) {
  size_t n = strlen(node);
  if (!strcasecmp(node, "localhost") || (n > 10 && !strcasecmp(node + n - 10, ".localhost"))) return 1;
  struct in_addr a4;
  struct in6_addr a6;
  return inet_pton(AF_INET, node, &a4) == 1 || inet_pton(AF_INET6, node, &a6) == 1;
}

static int netshim_getaddrinfo(const char *node, const char *service, const struct addrinfo *hints,
                               struct addrinfo **res) {
  if (g_enabled && node && !is_local_name(node) && current_mode() == MODE_OFFLINE) return EAI_NONAME;
  return getaddrinfo(node, service, hints, res);
}
DYLD_INTERPOSE(netshim_getaddrinfo, getaddrinfo)

static int netshim_getpeername(int fd, struct sockaddr *addr, socklen_t *len) {
  int rc = getpeername(fd, addr, len);
  if (rc == 0 && addr && len && fd >= 0 && fd < MAX_TRACKED_FD) {
    socklen_t plen = g_peers[fd].len;
    if (plen) {
      memcpy(addr, &g_peers[fd].addr, plen < *len ? plen : *len);
      *len = plen;
    }
  }
  return rc;
}
DYLD_INTERPOSE(netshim_getpeername, getpeername)

static int netshim_close(int fd) {
  forget_peer(fd);
  return close(fd);
}
DYLD_INTERPOSE(netshim_close, close)
