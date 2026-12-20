"""Staged error structure shared by the news reader (spec section 6)."""
import secrets
from datetime import datetime

STAGES = {
    'client': '脚本→服务器',
    'tokenize': '切句分词',
    'gateway': '服务器→CodeBuddy 网关',
    'model': '模型生成',
    'format': '解析回复',
    'stream': '推送到网页',
    'vocab': '服务器→背词本',
    'grammar': '服务器→语法同步',
}


def new_request_id(now=None):
    now = now or datetime.now()
    return 'n-%s-%s' % (now.strftime('%Y%m%d'), secrets.token_hex(2))


class NewsError(Exception):
    def __init__(self, stage, reason, location=None, retryable=True, request_id=None):
        if stage not in STAGES:
            raise ValueError('unknown stage: %s' % stage)
        super().__init__(reason)
        now = datetime.now()
        self.stage = stage
        self.reason = reason
        self.location = location
        self.retryable = retryable
        self.request_id = request_id or new_request_id(now)
        self.time = now.strftime('%H:%M:%S')

    def to_dict(self):
        return {'stage': self.stage, 'stage_label': STAGES[self.stage], 'location': self.location,
                'reason': self.reason, 'retryable': self.retryable,
                'request_id': self.request_id, 'time': self.time}
