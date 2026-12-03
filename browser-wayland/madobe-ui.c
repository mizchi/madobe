/* Guest CLI. The host implements the command vocabulary and permissions. */
#include <errno.h>
#include <linux/vm_sockets.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static int send_all(int fd, const void *data, size_t count) {
  const unsigned char *p = data;
  while (count != 0) {
    ssize_t n = write(fd, p, count);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    p += n;
    count -= (size_t)n;
  }
  return 0;
}

static int receive_all(int fd, void *data, size_t count) {
  unsigned char *p = data;
  while (count != 0) {
    ssize_t n = read(fd, p, count);
    if (n < 0 && errno == EINTR) continue;
    if (n == 0) errno = ECONNRESET;
    if (n <= 0) return -1;
    p += n;
    count -= (size_t)n;
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2 || (argc == 2 && (strcmp(argv[1], "--help") == 0 || strcmp(argv[1], "-h") == 0))) {
    puts("madobe-ui [--personal|--agent] COMMAND\n"
         "  windows | apps | layout | notifications | tree WINDOW\n"
         "  click WINDOW NODE | set WINDOW NODE TEXT\n"
         "  launch APP | minimize WINDOW | restore WINDOW | maximize WINDOW\n"
         "  unmaximize | arrange | close WINDOW | status ID\n"
         "  load node|moonbit");
    return argc < 2 ? 2 : 0;
  }

  size_t length = 0;
  for (int i = 1; i < argc; i++) {
    const size_t size = strlen(argv[i]) + 1;
    if (size > 8192 - length) {
      fputs("madobe-ui: command exceeds 8192 bytes\n", stderr);
      return 2;
    }
    length += size;
  }
  const struct sockaddr_vm host = { .svm_family = AF_VSOCK, .svm_port = 1024, .svm_cid = VMADDR_CID_HOST };
  const int fd = socket(AF_VSOCK, SOCK_STREAM, 0);
  if (fd < 0 || connect(fd, (const struct sockaddr *)&host, sizeof(host)) != 0) {
    perror("madobe-ui: connect to desktop");
    return 1;
  }
  const struct timeval timeout = { .tv_sec = 120 };
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
  unsigned char prefix[] = { length & 255, (length >> 8) & 255, 0, 0 };
  if (send_all(fd, prefix, sizeof(prefix)) != 0) goto io_error;
  for (int i = 1; i < argc; i++) if (send_all(fd, argv[i], strlen(argv[i]) + 1) != 0) goto io_error;

  unsigned char header[5], buffer[8192];
  if (receive_all(fd, header, sizeof(header)) != 0) goto io_error;
  uint32_t bytes = header[1] | (uint32_t)header[2] << 8 | (uint32_t)header[3] << 16 | (uint32_t)header[4] << 24;
  if (header[0] > 1 || bytes > 2 * 1024 * 1024) {
    fputs("madobe-ui: invalid desktop response\n", stderr);
    return 1;
  }
  while (bytes > 0) {
    size_t chunk = bytes < sizeof(buffer) ? bytes : sizeof(buffer);
    if (receive_all(fd, buffer, chunk) != 0 || send_all(STDOUT_FILENO, buffer, chunk) != 0) goto io_error;
    bytes -= chunk;
  }
  return header[0];

io_error:
  perror("madobe-ui: desktop connection");
  return 1;
}
