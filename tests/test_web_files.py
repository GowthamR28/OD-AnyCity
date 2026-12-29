"""Every file the page loads must be in the repo. web/vendor once went missing, which leaves a blank map."""
import re
import unittest
from pathlib import Path

WEB = Path(__file__).resolve().parents[1] / "web"
PATTERNS = {
    ".html": r"""(?:href|src)="([^"#:]+\.\w+)"|:"(\./[^"]+\.js)\"""",
    ".js": r"""(?:from|import)\s*\(?\s*["'](\.[^"']+)["']""",
    ".css": r"""url\(["']?([^"')#:]+)["']?\)""",
}


class WebFiles(unittest.TestCase):
    def test_everything_the_page_loads_exists(self):
        found = []
        for page in [p for p in WEB.glob("*") if p.suffix in PATTERNS]:
            for groups in re.finditer(PATTERNS[page.suffix], page.read_text(encoding="utf-8")):
                name = next(g for g in groups.groups() if g)
                found.append(name)
                self.assertTrue((page.parent / name).is_file(), f"{page.name} needs {name}")
        for needed in ("maplibre-gl.mjs", "maplibre-gl.css", "terra-draw.js"):
            self.assertTrue(any(needed in f for f in found), f"{needed} was not looked for")
        self.assertTrue((WEB / "vendor/maplibre-gl-worker.mjs").is_file())


if __name__ == "__main__":
    unittest.main()
