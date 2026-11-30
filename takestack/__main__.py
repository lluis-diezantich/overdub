from __future__ import annotations

import argparse
import logging
import sys
import threading
import time
from pathlib import Path

from . import recording
from .export import export_runner
from .jobs import Jobs
from .media import convert_runner, ffmpeg_status
from .server import App
from .store import NotFound, Store

DEFAULT_DATA = Path(__file__).resolve().parent.parent / 'data'


def start_recovery(store: Store, jobs: Jobs) -> None:
    """Every minute, finish recordings that stopped arriving (a crash or a closed tab)."""

    def loop() -> None:
        while True:
            try:
                recording.recover(store, jobs)
            except Exception:
                logging.exception('recovering recordings failed')
            time.sleep(recording.IDLE_SECONDS)

    threading.Thread(target=loop, name='recovery', daemon=True).start()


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
    jobs = Jobs({'convert': convert_runner(store), 'export': export_runner(store)})
    # Conversions interrupted by a restart are started again.
    for project in store.projects():
        for take_id in project.take_ids():
            try:
                if project.take(take_id).get('status') == 'processing':
                    jobs.submit('convert', project.id, take_id)
            except NotFound:
                pass
    jobs.start()
    start_recovery(store, jobs)

    app = App((args.host, args.port), store, jobs, status=lambda: status)
    # Camera and microphone only work on localhost or HTTPS, so point people at localhost.
    logging.info('Open http://localhost:%d', args.port)
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        logging.info('Stopped')


if __name__ == '__main__':
    main()
