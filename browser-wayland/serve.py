"""Serve static demo assets with the headers required for Wasm shared memory."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import argparse
import functools


def accepts_gzip(header):
    weights = {}
    for item in header.lower().split(","):
        coding, _, params = item.strip().partition(";")
        try:
            weights[coding.strip()] = float(params.strip().removeprefix("q=")) if params else 1
        except ValueError:
            continue
    return weights.get("gzip", weights.get("*", 0)) > 0


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".mjs": "text/javascript"}

    def translate_path(self, path):
        base = Path(self.directory)
        file = Path(super().translate_path(path))
        relative = file.relative_to(base)
        if relative.parts[:2] == ("desktop", "linux"):
            file = base.joinpath(*relative.parts[2:])
        elif relative.parts[:1] == ("desktop",):
            return str((base.parent / "proto-canvas" / "www").joinpath(*relative.parts[1:]))
        if file == base / "ghostty-vt.wasm":
            return str(base.parent / "proto-canvas" / "www" / file.name)
        if file.parent == base / "terminal-renderer" and file.suffix == ".js":
            return str(base.parent / "proto-canvas/node_modules/ghostty-web/dist" / file.name)
        if file.relative_to(base).parts[:1] == ("node_modules",):
            compressed = base / "http-gzip" / (str(file.relative_to(base)) + ".gz")
            if compressed.is_file():
                self.vary_encoding = True
                if accepts_gzip(self.headers.get("Accept-Encoding", "")):
                    self.gzip_encoded = True
                    return str(compressed)
        return str(file)

    def send_head(self):
        self.gzip_encoded = False
        self.vary_encoding = False
        return super().send_head()

    def guess_type(self, path):
        return super().guess_type(path[:-3] if self.gzip_encoded else path)

    def end_headers(self):
        if getattr(self, "vary_encoding", False):
            self.send_header("Vary", "Accept-Encoding")
        if getattr(self, "gzip_encoded", False):
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=4173)
    port = parser.parse_args().port
    handler = functools.partial(Handler, directory=Path(__file__).resolve().parent)
    with ThreadingHTTPServer(("127.0.0.1", port), handler) as server:
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        server.serve_forever()
