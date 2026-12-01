from __future__ import annotations

from takestack.jobs import Job, JobFailed, Jobs, check_cancelled


def test_jobs_run_in_order_and_report_progress() -> None:
    seen: list[float] = []

    def runner(job: Job) -> str:
        job.report(0.5)
        seen.append(job.progress)
        return f'made {job.target}'

    jobs = Jobs({'export': runner})
    first = jobs.submit('export', 'p', 'video')
    second = jobs.submit('export', 'p', 'audio')
    assert jobs.run_next(timeout=1) is first
    assert (first.state, first.progress, first.result) == ('done', 1.0, 'made video')
    assert second.state == 'queued'
    assert jobs.run_next(timeout=1) is second
    assert seen == [0.5, 0.5]


def test_same_job_is_not_queued_twice() -> None:
    jobs = Jobs({'convert': lambda job: None})
    assert jobs.submit('convert', 'p', 't') is jobs.submit('convert', 'p', 't')
    jobs.run_next(timeout=1)
    assert jobs.run_next(timeout=0.01) is None


def test_failures_keep_user_messages_and_hide_others() -> None:
    def fails(job: Job) -> None:
        raise JobFailed('the recording is empty')

    def crashes(job: Job) -> None:
        raise RuntimeError('internal detail')

    jobs = Jobs({'a': fails, 'b': crashes})
    a = jobs.submit('a', 'p', 't')
    b = jobs.submit('b', 'p', 't')
    jobs.run_next(timeout=1)
    jobs.run_next(timeout=1)
    assert (a.state, a.error) == ('error', 'the recording is empty')
    assert b.state == 'error'
    assert 'internal detail' not in (b.error or '')
    assert jobs.get(a.id) is a


def test_progress_never_goes_backwards() -> None:
    job = Job('id', 'export', 'p', 't')
    job.report(0.6)
    job.report(0.2)
    job.report(7)
    assert job.progress == 1.0


def test_a_job_can_be_cancelled_before_or_while_it_runs() -> None:
    def runner(job: Job) -> None:
        job.cancelled = True  # as if asked while working
        check_cancelled(job)

    jobs = Jobs({'export': runner, 'other': lambda job: None})
    waiting = jobs.submit('other', 'p', 't')
    jobs.cancel(waiting)
    assert waiting.state == 'cancelled'
    assert jobs.run_next(timeout=1) is waiting and waiting.state == 'cancelled'
    # A cancelled job doesn't stop the same one being asked for again.
    assert jobs.submit('other', 'p', 't') is not waiting

    working = jobs.submit('export', 'p', 'video')
    jobs.run_next(timeout=1)
    jobs.run_next(timeout=1)
    assert working.state == 'cancelled' and working.error is None
