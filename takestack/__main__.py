from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from .jobs import Job, JobFailed, Jobs
from .media import ffmpeg_status
from .server import App
from .store import Store

DEFAULT_DATA = Path(__file__).resolve().parent.parent / 'data'


def not_built_yet(job: Job) -> None:
    raise JobFailed(f'{job.kind} is not available yet')


def main() -> None:
    parser = argparse.ArgumentParser(description='Multitrack audio + video recorder.')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument(
        '--data', type=Path, default=DEFAULT_DATA, help='where projects and settings are stored'
    )
    parser.add_argument('--verbose', action='store_true', help='log every HTTP request')
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format='%(asctime)s %(message)s',
        datefmt='%H:%M:%S',
    )
    status = ffmpeg_status()
    if not status['ffmpeg']:
        logging.error(status['message'])
        sys.exit(1)

    store = Store(args.data)
    jobs = Jobs({'convert': not_built_yet, 'export': not_built_yet})
    jobs.start()

    app = App((args.host, args.port), store, jobs, status=lambda: status)
    # Camera and microphone only work on localhost or HTTPS, so point people at localhost.
    logging.info('Open http://localhost:%d', args.port)
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        logging.info('Stopped')


if __name__ == '__main__':
    main()
