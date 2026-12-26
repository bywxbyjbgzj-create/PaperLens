from __future__ import annotations

import threading
import time
from collections import deque
from typing import Any, Callable, Iterable


class BackgroundIndexQueue:
    """Single-thread low-priority background indexer so foreground reads stay snappy."""

    def __init__(
        self,
        delay_sec: float = 0.25,
        thread_name: str = "paperlens-bg-indexer",
    ) -> None:
        self._delay_sec = delay_sec
        self._thread_name = thread_name
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._queue: deque[str] = deque()
        self._queued_set: set[str] = set()
        self._current_paper_id: str | None = None
        self._running = False
        self._completed_count = 0
        self._failed_count = 0
        self._last_error = ""
        self._stop = False
        self._worker_fn: Callable[[str], Any] | None = None
        self._thread: threading.Thread | None = None

    def start(self, worker_fn: Callable[[str], Any]) -> None:
        with self._lock:
            self._worker_fn = worker_fn
            if self._thread and self._thread.is_alive():
                return
            self._stop = False
            self._thread = threading.Thread(
                target=self._run_loop, name=self._thread_name, daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
        with self._lock:
            self._stop = True
            self._cond.notify_all()
            th = self._thread
        if th and th.is_alive():
            th.join(timeout=1.5)

    def enqueue_many(self, paper_ids: Iterable[str]) -> int:
        added = 0
        with self._lock:
            for raw_id in paper_ids:
                pid = str(raw_id or "").strip()
                if not pid:
                    continue
                if pid == self._current_paper_id or pid in self._queued_set:
                    continue
                self._queue.append(pid)
                self._queued_set.add(pid)
                added += 1
            if added > 0:
                self._cond.notify()
        return added

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            return {
                "running": self._running,
                "pending": len(self._queue),
                "currentPaperId": self._current_paper_id,
                "completedCount": self._completed_count,
                "failedCount": self._failed_count,
            }

    def _run_loop(self) -> None:
        while True:
            with self._lock:
                from .backup_service import maintenance
                while (not self._queue or maintenance.is_set()) and not self._stop:
                    self._running = False
                    self._current_paper_id = None
                    self._cond.wait(timeout=1.0)
                if self._stop:
                    self._running = False
                    self._current_paper_id = None
                    return
                pid = self._queue.popleft()
                self._queued_set.discard(pid)
                self._running = True
                self._current_paper_id = pid
                worker = self._worker_fn

            # Brief low-priority yield so foreground PDF/API requests take precedence
            time.sleep(self._delay_sec)

            try:
                if worker is not None:
                    worker(pid)
                with self._lock:
                    self._completed_count += 1
            except Exception as exc:
                with self._lock:
                    self._failed_count += 1
                    self._last_error = str(exc)
            finally:
                with self._lock:
                    self._current_paper_id = None
                    if not self._queue:
                        self._running = False


index_queue = BackgroundIndexQueue()
summary_queue = BackgroundIndexQueue(delay_sec=0.35, thread_name="paperlens-bg-summarizer")
