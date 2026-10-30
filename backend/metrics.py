"""Sample resident bytes of the service and its ASR child process."""

import os
from threading import Event, Thread
import psutil


class MemoryMonitor:
    def __init__(self):
        self.peak = 0
        self.stopped = Event()
        self.thread = Thread(target=self._sample, daemon=True)

    def _sample(self):
        process = psutil.Process(os.getpid())
        while not self.stopped.is_set():
            total = 0
            try:
                descendants = process.children(recursive=True)
            except psutil.Error:
                descendants = []
            for child in [process, *descendants]:
                try:
                    total += child.memory_info().rss
                except psutil.Error:
                    pass
            self.peak = max(self.peak, total)
            self.stopped.wait(0.1)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.stopped.set()
        self.thread.join(timeout=2)
