import json
import os
import subprocess
import sys


def main() -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        print(json.dumps({}))
        return

    if (
        payload.get("continuationActive") is True
        or payload.get("terminationReason") != "NO_TOOL_CALL"
    ):
        print(json.dumps({}))
        return

    cwd = payload.get("cwd")
    if not cwd or not os.path.isfile(os.path.join(cwd, "package.json")):
        print(json.dumps({}))
        return

    result = subprocess.run(
        "npm run check",
        cwd=cwd,
        shell=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )

    if result.returncode != 0:
        combined = "\n".join(
            part for part in (result.stdout, result.stderr) if part and part.strip()
        )
        lines = [line for line in combined.splitlines() if line.strip()]
        tail = (
            "\n".join(lines[-20:])
            if lines
            else f"npm run check failed with exit code {result.returncode}"
        )
        print(json.dumps({"decision": "continue", "reason": tail}))
        return

    print(json.dumps({}))


if __name__ == "__main__":
    main()
