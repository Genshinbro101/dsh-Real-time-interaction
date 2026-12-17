"""多线程静态服务器。

python -m http.server 是单线程的：一个 43MB 模型下载会把后续请求全堵住，
页面的热刷新轮询（每 1.5 秒一次 HEAD）会把下载拖成几十秒，看起来像卡死。
这里换成 ThreadingHTTPServer，并且对大文件关闭 keep-alive 之外的额外开销。

用法：
    python serve.py 8081 127.0.0.1 /path/to/webavatar
"""
import sys
import os
import json
import time
import functools
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_one_request(self):
        """浏览器取消请求（热刷新）会抛 ConnectionResetError，那是正常的，不要打 traceback。"""
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            self.close_connection = True

    def log_message(self, fmt, *args):
        # 只记录非 HEAD 的请求，别让热刷新轮询刷屏
        # pythonw 下 sys.stderr 是 None，BaseHTTPRequestHandler 默认往它写会崩，
        #   所以这里自己判空，绝不调 super().log_message。
        if self.command == "HEAD":
            return
        if sys.stderr is None:
            return
        try:
            sys.stderr.write("%s - - [%s] %s\n" % (
                self.address_string(),
                self.log_date_time_string(),
                fmt % args,
            ))
        except Exception:
            pass



    def do_POST(self):
        # 触碰上报：前端点一下模型就 POST 到这里，主机侧读 touches.jsonl 就能感知
        if self.path.split('?')[0] == '/__touch':   # 精确匹配：别把 /__touchbub 也吃进来
            try:
                ln = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(ln).decode('utf-8') or '{}'
                data = json.loads(body)
                data['ts'] = time.time()
                with open(os.path.join(self.directory, 'touches.jsonl'), 'a', encoding='utf-8') as f:
                    f.write(json.dumps(data, ensure_ascii=False) + "\n")
                out = b'{"ok":true}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            except Exception as e:
                out = json.dumps({'ok': False, 'err': str(e)}).encode()
                self.send_response(500)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            return
        # 主机侧往「触碰气泡」（右上角实时更新的那个）推一条话
        #   和 /__say 不同：这个不进聊天窗列表，只给 touchbubble 用。
        if self.path.startswith('/__touchbub'):
            try:
                ln = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(ln).decode('utf-8') or '{}'
                data = json.loads(body)
                fp = os.path.join(self.directory, 'touchbub.json')
                old = {'id': 0}
                if os.path.exists(fp):
                    try:
                        with open(fp, encoding='utf-8') as f:
                            old = json.load(f) or {'id': 0}
                    except Exception:
                        old = {'id': 0}
                nid = int(old.get('id') or 0) + 1
                rec = {'id': nid, 'text': str(data.get('text', ''))[:500], 'ts': time.time()}
                with open(fp, 'w', encoding='utf-8') as f:
                    json.dump(rec, f, ensure_ascii=False)
                out = json.dumps({'ok': True, 'id': nid}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            except Exception as e:
                out = json.dumps({'ok': False, 'err': str(e)}).encode()
                self.send_response(500)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            return
        # 主机侧往聊天窗推一条话（我从脚本/命令行调用）
        if self.path.startswith('/__say'):
            try:
                ln = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(ln).decode('utf-8') or '{}'
                data = json.loads(body)
                fp = os.path.join(self.directory, 'chat.json')
                box = {'msgs': []}
                if os.path.exists(fp):
                    try:
                        with open(fp, encoding='utf-8') as f:
                            box = json.load(f)
                    except Exception:
                        box = {'msgs': []}
                msgs = box.get('msgs') or []
                nid = (msgs[-1]['id'] + 1) if msgs else 1
                msgs.append({'id': nid, 'who': data.get('who', 'kunkun'),
                             'text': str(data.get('text', ''))[:500],
                             'part': data.get('part', ''), 'ts': time.time()})
                msgs = msgs[-80:]
                with open(fp, 'w', encoding='utf-8') as f:
                    json.dump({'msgs': msgs}, f, ensure_ascii=False)
                out = json.dumps({'ok': True, 'id': nid}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            except Exception as e:
                out = json.dumps({'ok': False, 'err': str(e)}).encode()
                self.send_response(500)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            return
        if self.path.startswith('/__paint'):
            try:
                ln = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(ln).decode('utf-8')
                data = json.loads(body)
                with open(os.path.join(self.directory, 'paint.json'), 'w', encoding='utf-8') as f:
                    json.dump(data, f, ensure_ascii=False)
                out = json.dumps({'ok': True, 'n': len(data.get('verts') or [])}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            except Exception as e:
                out = json.dumps({'ok': False, 'err': str(e)}).encode()
                self.send_response(500)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            return
        if self.path.startswith("/__pose"):
            try:
                n = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(n)
                fp = os.path.join(self.directory, "poses.json")
                with open(fp, "wb") as f:
                    f.write(body)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
            except Exception as e:
                self.send_response(500)
                self.end_headers()
            return
        self.send_response(404)
        self.end_headers()

    def do_GET(self):
        # 当前角色人格：读页面目录下的 persona.json（由 webchat-bridge 保存设置时写入）。
        #   读不到就是 default —— 页面的触碰台词跟着这个文件换。
        if self.path.startswith('/__persona'):
            persona = 'default'
            brand = ''
            stamp = 0
            try:
                p = os.path.join(self.directory, 'persona.json')
                if os.path.exists(p):
                    # 用文件 mtime 当版本号：设置页每保存一次就会变，页面据此判断要不要换台词
                    stamp = int(os.path.getmtime(p) * 1000)
                    with open(p, encoding='utf-8') as f:
                        _j = json.load(f) or {}
                        persona = _j.get('persona') or 'default'
                        brand = _j.get('brand') or ''
            except Exception:
                persona = 'default'
            out = json.dumps({'persona': persona, 'brand': brand, 'stamp': stamp}, ensure_ascii=False).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        # 前端上报（错误/统计）：把 query 原样追加到 stats.log，方便排查控制台报错
        if self.path.startswith('/__stats'):
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                rec = {k: (v[0] if v else '') for k, v in q.items()}
                rec['ts'] = time.strftime('%H:%M:%S')
                with open(os.path.join(self.directory, 'stats.log'), 'a', encoding='utf-8') as f:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            except Exception:
                pass
            out = b'{}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        # 触碰气泡轮询：?after=<id> 只要比它新的那条（没有就只回 id）
        if self.path.startswith('/__touchbub'):
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                after = int((q.get('after') or ['0'])[0])
                fp = os.path.join(self.directory, 'touchbub.json')
                rec = {'id': 0}
                if os.path.exists(fp):
                    with open(fp, encoding='utf-8') as f:
                        rec = json.load(f) or {'id': 0}
                if int(rec.get('id') or 0) <= after:
                    rec = {'id': int(rec.get('id') or 0)}
                out = json.dumps(rec, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(out)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(out)
            except Exception:
                try:
                    self.send_response(500)
                    self.end_headers()
                except Exception:
                    pass
            return
        # 聊天窗轮询：?after=<id> 只取比它新的
        if self.path.startswith('/__chat'):
            try:
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                after = int((q.get('after') or ['0'])[0])
                fp = os.path.join(self.directory, 'chat.json')
                box = {'msgs': []}
                if os.path.exists(fp):
                    with open(fp, encoding='utf-8') as f:
                        box = json.load(f)
                msgs = [m for m in (box.get('msgs') or []) if m.get('id', 0) > after]
                out = json.dumps({'msgs': msgs}, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(out)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(out)
            except Exception:
                try:
                    self.send_response(500)
                    self.end_headers()
                except Exception:
                    pass
            return
        # 姿态库读取
        if self.path.startswith("/__pose"):
            try:
                fp = os.path.join(self.directory, "poses.json")
                data = b"{}"
                if os.path.exists(fp):
                    with open(fp, "rb") as f:
                        data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(data)
            except Exception:
                pass
            return

        # 互动遥测：写进单独的文件，方便主机侧实时读取
        if self.path.startswith("/__telemetry"):
            try:
                from urllib.parse import unquote, parse_qs, urlparse
                q = parse_qs(urlparse(self.path).query)
                parts = [f"{k}={unquote(v[0])}" for k, v in q.items()]
                line = time.strftime("%H:%M:%S") + "  " + "  ".join(parts) + "\n"
                with open(os.path.join(self.directory, "telemetry.log"), "a", encoding="utf-8") as f:
                    f.write(line)
            except Exception:
                pass
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            return

        # 模型如果有预压好的 .gz，且客户端接受 gzip，就直接发压缩流
        path = self.path.split("?")[0]
        if path.startswith("/models/") and path.endswith(".vrm"):
            accepts = "gzip" in (self.headers.get("Accept-Encoding") or "")
            gz_path = self.translate_path(path) + ".gz"
            if accepts and os.path.exists(gz_path):
                try:
                    st = os.stat(gz_path)
                    self.send_response(200)
                    self.send_header("Content-Type", "model/gltf-binary")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(st.st_size))
                    self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                    self.end_headers()
                    with open(gz_path, "rb") as f:
                        while True:
                            chunk = f.read(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                    return
                except Exception:
                    pass
        return super().do_GET()

    def end_headers(self):
        path = self.path.split("?")[0]
        has_ver = "?v=" in self.path
        if path.startswith("/models/") and has_ver:
            # 带版本号的模型：同版本只下载一次（省流量的大头）
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        elif path.startswith("/js/"):
            # 自己改的脚本（skirt-physics.js 等）不能长期缓存：
            #   7 天缓存 + 热重载 = 改了没反应、偶尔还撞出 404。
            #   第三方库（cannon-es.js）本来就是静态的，多取一次也没关系。
            self.send_header("Cache-Control", "no-cache")
        else:
            # 页面和脚本：每次都取最新的
            self.send_header("Cache-Control", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def copyfile(self, src, dst):
        # 64KB 一块，比默认 8KB 快得多
        while True:
            buf = src.read(65536)
            if not buf:
                break
            dst.write(buf)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8081
    host = sys.argv[2] if len(sys.argv) > 2 else "127.0.0.1"
    directory = sys.argv[3] if len(sys.argv) > 3 else os.getcwd()
    handler = functools.partial(Handler, directory=directory)
    srv = _QuietServer((host, port), handler)
    srv.daemon_threads = True
    # pythonw 下 sys.stdout 是 None，直接 print 会崩；有控制台才打
    if sys.stdout is not None:
        print(f"serving {directory} on http://{host}:{port} (threaded)")
    srv.serve_forever()


class _QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return            # 浏览器取消连接，属正常
        super().handle_error(request, client_address)


if __name__ == "__main__":
    main()
