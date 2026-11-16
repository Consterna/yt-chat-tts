import json
import os
import subprocess
import sys
import tempfile
from typing import IO


def _to_text(value: str | bytes | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value


def _read_temp_file(handle: IO[bytes]) -> str:
    try:
        handle.seek(0)
        return _to_text(handle.read())
    except Exception:
        return ""


def _collect_combined(
    out_file: IO[bytes],
    err_file: IO[bytes],
    stdout_val: str | bytes | None,
    stderr_val: str | bytes | None,
) -> str:
    out_text = _to_text(stdout_val) or _read_temp_file(out_file)
    err_text = _to_text(stderr_val) or _read_temp_file(err_file)
    return "\n".join(part for part in (out_text, err_text) if part and part.strip())


def main() -> None:
    try:
        if hasattr(sys.stdin, "buffer"):
            raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
        else:
            raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        print(json.dumps({}))
        return

    if not isinstance(payload, dict):
        print(json.dumps({}))
        return

    if (
        payload.get("continuationActive") is True
        or payload.get("terminationReason") != "NO_TOOL_CALL"
    ):
        print(json.dumps({}))
        return

    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd:
        print(json.dumps({}))
        return
    cwd = os.path.realpath(cwd)
    if not os.path.isfile(os.path.join(cwd, "package.json")):
        print(json.dumps({}))
        return

    try:
        with (
            tempfile.TemporaryFile(mode="w+b") as out_file,
            tempfile.TemporaryFile(mode="w+b") as err_file,
        ):
            try:
                result = subprocess.run(
                    "npm run check",
                    cwd=cwd,
                    shell=True,
                    stdin=subprocess.DEVNULL,
                    stdout=out_file,
                    stderr=err_file,
                    timeout=105,
                )
            except subprocess.TimeoutExpired as exc:
                combined = _collect_combined(out_file, err_file, exc.stdout, exc.stderr)
                lines = [line for line in combined.splitlines() if line.strip()]
                msg = f"npm run check timed out after {exc.timeout}s"
                tail = "\n".join([msg, *lines[-20:]]) if lines else msg
                print(json.dumps({"decision": "continue", "reason": tail}))
                return

            if result.returncode != 0:
                combined = _collect_combined(out_file, err_file, result.stdout, result.stderr)
                lines = [line for line in combined.splitlines() if line.strip()]
                tail = (
                    "\n".join(lines[-20:])
                    if lines
                    else f"npm run check failed with exit code {result.returncode}"
                )
                print(json.dumps({"decision": "continue", "reason": tail}))
                return
    except Exception as exc:
        print(json.dumps({"decision": "continue", "reason": f"verify_stop error: {exc}"}))
        return

    print(json.dumps({}))


if __name__ == "__main__":
    main()
