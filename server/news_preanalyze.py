"""Server-side background full-article sentence pre-analysis with single-article locking,
conservative concurrency (default 2), adaptive rate-limit throttling and retry backoff.
"""
import hashlib
import json
import secrets
import threading
import time

from .llm import R_BAD_KEY, R_QUEUE
from .news_errors import NewsError
from .news_jobs import ClientGone

DEFAULT_CONCURRENCY = 2
MAX_RETRIES = 2
RETRY_BACKOFFS = (2.0, 6.0)
FINISHED_TTL = 1800.0
MAX_PREANALYZE_PARAGRAPHS = 200
MAX_PREANALYZE_SENTENCES = 300
MAX_PREANALYZE_CHARS = 30000
MAX_TITLE = 120

R_LOCKED = '另一篇文章正在预分析，请等待完成或先取消'
R_SAME_RUNNING = '当前文章正在预分析，请先取消后再重新预分析'
R_NO_RETRY = '当前没有可重试的失败句子'


def _client_error(reason):
    return NewsError('client', reason, retryable=False)


def _is_fatal(error):
    if not isinstance(error, NewsError):
        return False
    if not error.retryable:
        return True
    return error.stage == 'gateway' and error.reason == R_BAD_KEY


def _is_rate_limit(error):
    return isinstance(error, NewsError) and error.stage == 'model' and error.reason == R_QUEUE


def normalize_payload(data, max_paragraph=4000, allow_empty=False):
    """Validate and deduplicate `{title?, paragraphs, items: [{p, s}]}` -> `(title, paragraphs, pairs, article_id)`.

    Each entry in `pairs` is `(p_idx, paragraph, sentence)`.
    When `allow_empty=True` and neither `paragraphs` nor `items` is provided, returns `('', [], [], '')`
    so callers can inspect only the active background task.
    """
    if not isinstance(data, dict):
        raise _client_error('预分析请求格式不对')
    raw_title = data.get('title')
    if raw_title is None:
        title = ''
    elif isinstance(raw_title, str):
        title = ' '.join(raw_title.split())[:MAX_TITLE]
    else:
        raise _client_error('文章标题无效')

    has_paragraphs = 'paragraphs' in data and data['paragraphs'] is not None
    has_items = 'items' in data and data['items'] is not None
    if allow_empty and not has_paragraphs and not has_items:
        return title, [], [], ''

    paragraphs = data.get('paragraphs')
    items = data.get('items')
    if not isinstance(paragraphs, list) or not isinstance(items, list):
        raise _client_error('预分析句子列表无效')
    if len(paragraphs) > MAX_PREANALYZE_PARAGRAPHS:
        raise _client_error('预分析段落数超过 %d 段' % MAX_PREANALYZE_PARAGRAPHS)
    if len(items) > MAX_PREANALYZE_SENTENCES:
        raise _client_error('预分析句子数超过 %d 句' % MAX_PREANALYZE_SENTENCES)

    total_chars = 0
    for p in paragraphs:
        if not isinstance(p, str) or not 1 <= len(p) <= max_paragraph:
            raise _client_error('段落无效')
        total_chars += len(p)
    if total_chars > MAX_PREANALYZE_CHARS:
        raise _client_error('预分析内容超过 %d 字' % MAX_PREANALYZE_CHARS)

    pairs = []
    seen = set()
    for entry in items:
        if not isinstance(entry, dict):
            raise _client_error('句子格式无效')
        idx = entry.get('p')
        sent = entry.get('s')
        if type(idx) is not int or not 0 <= idx < len(paragraphs):
            raise _client_error('句子段落索引无效')
        if not isinstance(sent, str) or not 1 <= len(sent) <= max_paragraph:
            raise _client_error('句子无效')
        para = paragraphs[idx]
        if sent not in para:
            raise _client_error('句子不在段落中')
        key = (para, sent)
        if key not in seen:
            seen.add(key)
            pairs.append((idx, para, sent))

    if not pairs:
        return title, [], [], ''
    encoded = json.dumps([(para, sent) for _idx, para, sent in pairs], ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    article_id = hashlib.sha256(encoded).hexdigest()[:16]
    return title, list(paragraphs), pairs, article_id


class _PreanalyzeTask:
    def __init__(self, task_id, article_id, title, provider, model, effort, paragraphs, items, pending_indices,
                 cached_count, concurrency, lock):
        self.id = task_id
        self.article_id = article_id
        self.title = title
        self.provider = provider
        self.model = model
        self.effort = effort
        self.paragraphs = paragraphs
        self.items = items  # [{'p': int, 'paragraph': str, 'sentence': str, 'context': str, 'cache_key': str}]
        # Pending entries: [idx, attempt, ready_at], ordered by idx for top-to-bottom reading priority.
        self.pending = [[idx, 0, 0.0] for idx in pending_indices]
        self.status = 'running' if self.pending else 'done'
        self.completed = cached_count
        self.failed_indices = []
        self.active_count = 0
        self.concurrency = concurrency
        self.throttled = False
        self.cooldown_until = 0.0
        self.fatal_error = None
        self.last_error = None
        self.cancel_reason = None
        self.finished_at = None
        self.credit_used = 0.0
        self.credit_known = False
        self.credit_measured_calls = 0
        self.credit_unmeasured_calls = 0
        self.cond = threading.Condition(lock)

    def is_stopped(self):
        return self.status != 'running'

    def snapshot(self, current_article_id=''):
        same = bool(current_article_id and self.article_id == current_article_id)
        pending_count = len(self.pending) + self.active_count
        err = self.fatal_error or self.last_error
        return {
            'id': self.id,
            'article_id': self.article_id,
            'same_article': same,
            'title': self.title,
            'status': self.status,
            'total': len(self.items),
            'completed': self.completed,
            'failed': len(self.failed_indices),
            'pending': pending_count if self.status == 'running' else 0,
            'active': self.active_count if self.status == 'running' else 0,
            'concurrency': self.concurrency,
            'throttled': self.throttled,
            'provider': self.provider,
            'model': self.model,
            'effort': self.effort,
            'error': dict(err) if err else None,
            'cancel_reason': self.cancel_reason,
            'retryable_failed': len(self.failed_indices) if self.status in ('done', 'cancelled', 'failed') else 0,
            'credit_used': round(self.credit_used, 4),
            'credit_known': self.credit_known,
            'credit_measured_calls': self.credit_measured_calls,
            'credit_unmeasured_calls': self.credit_unmeasured_calls,
        }


class PreanalyzeManager:
    """Manages at most one active full-article background pre-analysis task."""

    def __init__(self, service, max_concurrency=DEFAULT_CONCURRENCY, max_retries=MAX_RETRIES,
                 retry_backoffs=RETRY_BACKOFFS, finished_ttl=FINISHED_TTL, clock=time.monotonic):
        self._service = service
        self.max_concurrency = max(1, int(max_concurrency))
        self.max_retries = max(0, int(max_retries))
        self.retry_backoffs = tuple(retry_backoffs)
        self.finished_ttl = float(finished_ttl)
        self._clock = clock
        self._lock = threading.Lock()
        self._task = None

    def _expire_locked(self):
        task = self._task
        if task is not None and task.status != 'running' and task.finished_at is not None:
            if self._clock() - task.finished_at > self.finished_ttl:
                self._task = None

    def _active_model_info(self):
        try:
            provider, _hub, model, effort = self._service._analysis_model()
            return True, None, provider, model, effort
        except NewsError as err:
            return False, err.to_dict(), None, None, None

    def _credits_info(self, provider=None, force=False):
        try:
            hub = self._service._hub(provider)
            fn = getattr(hub, 'credits', None)
            if callable(fn):
                return fn(force=force)
        except Exception:
            return None
        return None

    def _build_contexts(self, paragraphs, pairs):
        from .news import build_article_context
        contexts = {}
        for p_idx, _para, _sent in pairs:
            if p_idx not in contexts:
                contexts[p_idx] = build_article_context(paragraphs, p_idx)
        return contexts

    def _build_items(self, provider, model, effort, paragraphs, pairs):
        contexts = self._build_contexts(paragraphs, pairs)
        return [
            {
                'p': p_idx,
                'paragraph': para,
                'sentence': sent,
                'context': contexts[p_idx],
                'cache_key': self._service._analysis_cache_key(
                    provider, model, effort, para, sent, '', context=contexts[p_idx],
                ),
            }
            for p_idx, para, sent in pairs
        ]

    def _visible_task_locked(self, article_id, model_ready, provider, model, effort):
        self._expire_locked()
        task = self._task
        if task is None:
            return None
        if task.status == 'running':
            return task.snapshot(article_id)
        # Finished/cancelled/failed tasks are only surfaced on the same article under the same model/effort.
        if not article_id or task.article_id != article_id:
            return None
        if model_ready and (task.provider != provider or task.model != model or task.effort != effort):
            return None
        return task.snapshot(article_id)

    def _status_response(self, paragraphs, pairs, article_id, model_info=None, force_credits=False):
        if model_info is None:
            model_ready, model_error, provider, model, effort = self._active_model_info()
        else:
            model_ready, model_error, provider, model, effort = model_info

        cached = 0
        if pairs and model_ready:
            contexts = self._build_contexts(paragraphs, pairs)
            keys = [
                self._service._analysis_cache_key(
                    provider, model, effort, para, sent, '', context=contexts[p_idx],
                )
                for p_idx, para, sent in pairs
            ]
            cached = len(self._service.store.analysis_cached_keys(keys))

        with self._lock:
            task_snap = self._visible_task_locked(article_id, model_ready, provider, model, effort)
        return {
            'article_id': article_id,
            'total': len(pairs),
            'cached': cached,
            'model_ready': model_ready,
            'model_error': model_error,
            'provider': provider,
            'model': model,
            'effort': effort,
            'credits': self._credits_info(provider, force=force_credits),
            'task': task_snap,
        }

    # -- public API ------------------------------------------------------------
    def status(self, data, max_paragraph=4000):
        refresh_credits = bool(data.get('refresh_credits')) if isinstance(data, dict) else False
        _title, paragraphs, pairs, article_id = normalize_payload(data, max_paragraph=max_paragraph, allow_empty=True)
        return self._status_response(paragraphs, pairs, article_id, force_credits=refresh_credits)

    def start(self, data, max_paragraph=4000):
        title, paragraphs, pairs, article_id = normalize_payload(data, max_paragraph=max_paragraph, allow_empty=False)
        force = data.get('force', False)
        if type(force) is not bool:
            raise _client_error('强制参数无效')
        if not pairs:
            raise _client_error('没有可分析的句子')
        provider, hub, model, effort = self._service._analysis_model()
        items = self._build_items(provider, model, effort, paragraphs, pairs)

        with self._lock:
            self._expire_locked()
            existing = self._task
            if existing is not None and existing.status == 'running':
                if (existing.article_id == article_id
                        and existing.provider == provider
                        and existing.model == model
                        and existing.effort == effort):
                    if force:
                        raise _client_error(R_SAME_RUNNING)
                    cached_keys = self._service.store.analysis_cached_keys([it['cache_key'] for it in items])
                    return {
                        'article_id': article_id,
                        'total': len(items),
                        'cached': len(cached_keys),
                        'model_ready': True,
                        'model_error': None,
                        'provider': provider,
                        'model': model,
                        'effort': effort,
                        'credits': self._credits_info(provider),
                        'task': existing.snapshot(article_id),
                    }
                raise _client_error(R_LOCKED)

            if force:
                self._service.store.analysis_delete_keys([it['cache_key'] for it in items])
                pending_indices = list(range(len(items)))
                cached_count = 0
            else:
                cached_keys = self._service.store.analysis_cached_keys([it['cache_key'] for it in items])
                pending_indices = [i for i, it in enumerate(items) if it['cache_key'] not in cached_keys]
                cached_count = len(items) - len(pending_indices)

            task = _PreanalyzeTask(
                task_id=secrets.token_urlsafe(12),
                article_id=article_id,
                title=title,
                provider=provider,
                model=model,
                effort=effort,
                paragraphs=paragraphs,
                items=items,
                pending_indices=pending_indices,
                cached_count=cached_count,
                concurrency=self.max_concurrency,
                lock=self._lock,
            )
            if not pending_indices:
                task.finished_at = self._clock()
            self._task = task
            snap = task.snapshot(article_id)

        if pending_indices:
            worker_count = min(self.max_concurrency, len(pending_indices))
            for n in range(worker_count):
                threading.Thread(
                    target=self._worker,
                    args=(task, hub),
                    name=f'news-preanalyze-{n}',
                    daemon=True,
                ).start()

        return {
            'article_id': article_id,
            'total': len(items),
            'cached': cached_count,
            'model_ready': True,
            'model_error': None,
            'provider': provider,
            'model': model,
            'effort': effort,
            'credits': self._credits_info(provider),
            'task': snap,
        }

    def retry(self, data, max_paragraph=4000):
        if not isinstance(data, dict):
            raise _client_error('重试参数无效')
        # If full payload is supplied, `start` naturally skips all cached sentences and runs only remaining/failed ones.
        if data.get('paragraphs') is not None or data.get('items') is not None:
            return self.start(data, max_paragraph=max_paragraph)

        task_id = data.get('task_id')
        if task_id is not None and (not isinstance(task_id, str) or not 1 <= len(task_id) <= 100):
            raise _client_error('任务编号无效')

        provider, hub, model, effort = self._service._analysis_model()
        with self._lock:
            self._expire_locked()
            existing = self._task
            if existing is None:
                raise _client_error(R_NO_RETRY)
            if existing.status == 'running':
                raise _client_error(R_LOCKED)
            if task_id and existing.id != task_id:
                raise _client_error(R_NO_RETRY)
            if not existing.failed_indices and existing.status == 'done':
                raise _client_error(R_NO_RETRY)
            pairs = [(it['p'], it['paragraph'], it['sentence']) for it in existing.items]
            paragraphs = list(existing.paragraphs)
            article_id = existing.article_id
            title = existing.title

        items = self._build_items(provider, model, effort, paragraphs, pairs)
        cached_keys = self._service.store.analysis_cached_keys([it['cache_key'] for it in items])
        pending_indices = [i for i, it in enumerate(items) if it['cache_key'] not in cached_keys]
        cached_count = len(items) - len(pending_indices)

        with self._lock:
            if self._task is not None and self._task.status == 'running':
                raise _client_error(R_LOCKED)
            task = _PreanalyzeTask(
                task_id=secrets.token_urlsafe(12),
                article_id=article_id,
                title=title,
                provider=provider,
                model=model,
                effort=effort,
                paragraphs=paragraphs,
                items=items,
                pending_indices=pending_indices,
                cached_count=cached_count,
                concurrency=self.max_concurrency,
                lock=self._lock,
            )
            if not pending_indices:
                task.finished_at = self._clock()
            self._task = task
            snap = task.snapshot(article_id)

        if pending_indices:
            worker_count = min(self.max_concurrency, len(pending_indices))
            for n in range(worker_count):
                threading.Thread(
                    target=self._worker,
                    args=(task, hub),
                    name=f'news-preanalyze-{n}',
                    daemon=True,
                ).start()

        return {
            'article_id': article_id,
            'total': len(items),
            'cached': cached_count,
            'model_ready': True,
            'model_error': None,
            'provider': provider,
            'model': model,
            'effort': effort,
            'credits': self._credits_info(provider),
            'task': snap,
        }

    def cancel(self, data=None, max_paragraph=4000, reason='user'):
        data = {} if data is None else data
        if not isinstance(data, dict):
            raise _client_error('取消参数无效')
        task_id = data.get('task_id')
        if task_id is not None and (not isinstance(task_id, str) or not 1 <= len(task_id) <= 100):
            raise _client_error('任务编号无效')
        _title, paragraphs, pairs, article_id = normalize_payload(data, max_paragraph=max_paragraph, allow_empty=True)
        with self._lock:
            self._expire_locked()
            task = self._task
            if task is not None and task.status == 'running':
                if task_id is None or task.id == task_id:
                    task.status = 'cancelled'
                    task.cancel_reason = reason
                    task.finished_at = self._clock()
                    task.cond.notify_all()
        return self._status_response(paragraphs, pairs, article_id)

    def cancel_if_settings_changed(self, provider, model=None, effort=None):
        """Auto-cancel any running batch whose snapshotted provider/model/effort no longer matches."""
        with self._lock:
            task = self._task
            if task is None or task.status != 'running':
                return False
            changed = task.provider != provider
            if not changed and model is not None:
                changed = task.model != model or task.effort != effort
            if not changed:
                return False
            task.status = 'cancelled'
            task.cancel_reason = 'model_changed'
            task.finished_at = self._clock()
            task.cond.notify_all()
            return True

    # -- worker loop -----------------------------------------------------------
    def _pop_next_locked(self, task):
        """Wait until the worker may claim the next sentence, or return None if the worker should exit."""
        while True:
            if task.status != 'running':
                return None
            if not task.pending:
                return None
            now = self._clock()
            if task.active_count >= task.concurrency:
                task.cond.wait(0.2)
                continue
            if now < task.cooldown_until:
                task.cond.wait(min(0.2, task.cooldown_until - now))
                continue
            # Pick the earliest-index item whose ready_at <= now.
            ready_pos = None
            earliest_ready = None
            for pos, (_idx, _attempt, ready_at) in enumerate(task.pending):
                if ready_at <= now:
                    ready_pos = pos
                    break
                if earliest_ready is None or ready_at < earliest_ready:
                    earliest_ready = ready_at
            if ready_pos is not None:
                idx, attempt, _ready_at = task.pending.pop(ready_pos)
                task.active_count += 1
                return idx, attempt
            wait_s = max(0.01, min(0.2, earliest_ready - now))
            task.cond.wait(wait_s)

    def _enqueue_retry_locked(self, task, idx, next_attempt, ready_at):
        # Keep pending sorted by sentence index so reading order is preserved.
        entry = [idx, next_attempt, ready_at]
        for pos, existing in enumerate(task.pending):
            if idx < existing[0]:
                task.pending.insert(pos, entry)
                return
        task.pending.append(entry)

    def _worker(self, task, hub):
        while True:
            with self._lock:
                claimed = self._pop_next_locked(task)
            if claimed is None:
                return
            idx, attempt = claimed
            item = task.items[idx]
            err = None
            succeeded = False

            def record_usage(info):
                credit = info.get('credit') if isinstance(info, dict) else None
                with self._lock:
                    if credit is not None:
                        task.credit_used += float(credit)
                        task.credit_known = True
                        task.credit_measured_calls += 1
                    else:
                        task.credit_unmeasured_calls += 1

            try:
                self._service._preanalyze_one(
                    provider=task.provider,
                    hub=hub,
                    model=task.model,
                    effort=task.effort,
                    paragraph=item['paragraph'],
                    sentence=item['sentence'],
                    cache_key=item['cache_key'],
                    stop_check=task.is_stopped,
                    context=item['context'],
                    on_usage=record_usage,
                )
                succeeded = True
            except ClientGone:
                pass
            except NewsError as error:
                err = error
                self._service.log_error(error, '/api/news/preanalyze')
            except Exception as error:
                err = NewsError('stream', '服务器内部错误：%s' % type(error).__name__, '预分析')
                self._service.log_error(err, '/api/news/preanalyze')

            with self._lock:
                task.active_count -= 1
                now = self._clock()
                if task.status == 'running':
                    if succeeded:
                        task.completed += 1
                    elif err is not None:
                        if _is_fatal(err):
                            task.status = 'failed'
                            task.fatal_error = err.to_dict()
                            task.finished_at = now
                        else:
                            delay = (
                                self.retry_backoffs[min(attempt, len(self.retry_backoffs) - 1)]
                                if self.retry_backoffs else 0.0
                            )
                            if _is_rate_limit(err):
                                task.concurrency = 1
                                task.throttled = True
                                if delay > 0:
                                    task.cooldown_until = max(task.cooldown_until, now + delay)
                            if attempt < self.max_retries:
                                self._enqueue_retry_locked(task, idx, attempt + 1, now + delay)
                            else:
                                if idx not in task.failed_indices:
                                    task.failed_indices.append(idx)
                                task.last_error = err.to_dict()
                    if task.status == 'running' and not task.pending and task.active_count == 0:
                        task.status = 'done'
                        task.finished_at = now
                        inv = getattr(hub, 'invalidate_credits', None)
                        if callable(inv):
                            inv()
                task.cond.notify_all()
