from __future__ import annotations

import shutil
import subprocess
from typing import Any

INSTALL_HINT = 'ffmpeg was not found. Install it with Homebrew: brew install ffmpeg'


def ffmpeg_status() -> dict[str, Any]:
    path = shutil.which('ffmpeg')
    if path is None or shutil.which('ffprobe') is None:
        return {'ffmpeg': False, 'message': INSTALL_HINT}
    out = subprocess.run([path, '-version'], capture_output=True, text=True, check=False).stdout
    return {'ffmpeg': True, 'version': out.split('\n', 1)[0]}
