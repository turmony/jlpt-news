"""Prompt templates and message builders for the news reader (spec section 5).

Only explained templates live here; no filled-in sample sentences, so the model has
nothing to copy. That is a rule for whoever edits this file, not something to tell the
model, so only the "answer in Chinese" part is sent.
"""

PRINCIPLES = '所有回答使用中文。'

GLOSS_TEMPLATE = '''<gloss>
  <meaning>中文释义。最多两个义项，用「；」分隔，每个义项不超过 15 个字。
    助词、助动词写出它的主要功能。</meaning>
</gloss>'''

ANALYSIS_TEMPLATE = '''<analysis>
  <translation>仅翻译「原句」本身的通顺准确中文译文（必填，不得遗漏，不得把文章背景或同段其他句子译入）</translation>
  <breakdown>
    <chunk>
      <phrase>直接摘自「原句」的连续意群或小句片段（须与原文字符一致）</phrase>
      <role>成分或修饰指向标签，例如「定语 → 名词」「理由 → 谓语」，不超过 12 个字</role>
      <note>一句话给出该块直译或核心点拨；如含易混助词、被动/使役施受关系或省略主语，自然融入此句点出</note>
    </chunk>
  </breakdown>
  <grammar>
    <item>
      <form>句中最核心的 1 个 N4 到 N1 语法形式，例如 〜ている</form>
      <level>N4、N3、N2、N1 之一</level>
      <brief>一句话说明功能，不超过 15 个字</brief>
      <connection>接续方式</connection>
      <usage>在本句中的具体用法和意思</usage>
      <confusable>容易混淆的形式及区别；没有就省略这个标签</confusable>
    </item>
  </grammar>
</analysis>

规则：
1. `<translation>` 和 `<breakdown>` 均为必填：先输出 `<translation>`，只能翻译「原句」本身，严禁把「文章背景」或「所在段落」中的其他句子混入译文；`<breakdown>` 与 `<grammar>` 也仅分析「原句」内部。
2. 提供了「文章背景」时，务必结合背景核对主语、施事者、人物性别与称谓后再翻译与拆解；遇到新闻标题、小标题或省略主语的表达（如体言止、空格并列、引语后省略动词），先依据背景确认真正的主语和人物关系。对文中人物的假名昵称或无法确认对应汉字的称呼，结合正文人名处理或保留原假名，切勿望文生义生造汉字。
3. 译文须区分叙述与引语，并理清多人物指代：
   - 引号外的新闻正文一律按报道视角使用第三人称（或明确称谓），严禁把省略主语的句子擅自译成第一人称「我」；
   - 引号（`「」`、`『』`）内的当事人原话采用忠实原话方式：保留中文双引号「“”」，维持说话人原本的第一、第二人称口吻与语气，不强行改写为第三人称转述，也不要在译文中额外插入原句没有的说话人标签；若独立引语未写明说话人，须在 `<breakdown>` 的 `<note>` 中依据背景点明说话人及对象；
   - 原句含嵌套长定语或句内切换主语时，按中文表达习惯适当拆顺语序，用不同人称或明确称谓区分各方人物，避免用「自己」造成指代错位。
4. `<breakdown>` 帮助读者快速看清句子结构：`<chunk>` 的 `<phrase>` 须直接摘自「原句」连续片段，短句或简单句轻拆 1 到 3 块，长难句按意群拆 2 到 5 块，聚焦主干、关键修饰指向与易错点，避免把简单词拆得过碎。
5. `<grammar>` 最多只输出 1 个最核心的 N4 到 N1 句型；若整句只是普通简单句、没有值得单讲的 N4 到 N1 句型，则省略整个 `<grammar>`。
6. 标签之外不写任何内容。'''

ASK_INSTRUCTIONS = ('回答用中文普通文字，不套模板、不用 XML 标签。要求简短；'
                    '能举例时给一个对比例句。')

VOCAB_RANK_TEMPLATE = '''<rank>
  <best>最贴合原句意思的候选编号（纯数字）</best>
  <order>按贴合度从高到低排列的全部候选编号，用英文逗号分隔</order>
</rank>'''

MAX_HISTORY_ROUNDS = 6
MAX_CHAT_HISTORY_ROUNDS = 12


def vocab_rank_messages(sentence, surface, pos, candidates):
    system = ('你是日语词典消歧助手。%s根据原句语境，从给定的 JLPT 词库候选中判断哪个词条最贴合当前词语在句中的意思。\n'
              '请严格按下面的模板回复，不要输出模板之外的内容：\n%s'
              % (PRINCIPLES, VOCAB_RANK_TEMPLATE))
    lines = ['原句：%s' % sentence, '当前词：%s（词性：%s）' % (surface, pos or '未知'), '', '候选词条：']
    for i, item in enumerate(candidates, 1):
        lines.append('%d. [%s] %s（%s） %s — %s' % (
            i, item.get('level', ''), item.get('word', ''), item.get('reading', ''),
            item.get('pos', ''), item.get('brief', ''),
        ))
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': '\n'.join(lines)}]


def gloss_messages(lemma, reading, pos):
    system = ('你是日语词典助手，服务于日语学习者。%s\n请严格按下面的模板回复，不要输出模板之外的内容：\n%s'
              % (PRINCIPLES, GLOSS_TEMPLATE))
    user = '词典形：%s\n读音：%s\n词性：%s' % (lemma, reading, pos)
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}]


def analysis_messages(paragraph, sentence, selection, context=''):
    system = ('你是日语老师，帮助日语学习者读懂新闻句子。%s\n请严格按下面的模板回复：\n%s'
              % (PRINCIPLES, ANALYSIS_TEMPLATE))
    lines = []
    if context:
        lines += ['文章背景（仅供理解人物关系、称谓与语境，不要翻译背景）：', '<context>', context, '</context>', '']
    if paragraph and (not context or paragraph != sentence):
        lines += ['所在段落：', paragraph, '']
    lines += ['原句：', sentence]
    if selection:
        lines += ['', '选中部分：', selection]
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': '\n'.join(lines)}]


def ask_messages(sentence, selection, analysis_text, history, question, context=''):
    lines = ['你是日语老师，正在和日语学习者讨论一个新闻句子。%s' % PRINCIPLES, ASK_INSTRUCTIONS]
    if context:
        lines += ['', '文章背景（仅供参考）：', '<context>', context, '</context>']
    lines += ['', '原句：', sentence]
    if selection:
        lines += ['', '选中部分：', selection]
    if analysis_text:
        lines += ['', '已给出的分析：', analysis_text]
    msgs = [{'role': 'system', 'content': '\n'.join(lines)}]
    for item in (history or [])[-MAX_HISTORY_ROUNDS:]:
        msgs.append({'role': 'user', 'content': item['q']})
        msgs.append({'role': 'assistant', 'content': item['a']})
    msgs.append({'role': 'user', 'content': question})
    return msgs


def article_chat_messages(title, article, history, question):
    lines = ['以下是一篇新闻全文，请将其作为对话上下文与用户自由交流。']
    if title:
        lines += ['', '标题：', title]
    lines += ['', '<article>', article, '</article>']
    msgs = [{'role': 'system', 'content': '\n'.join(lines)}]
    for item in (history or [])[-MAX_CHAT_HISTORY_ROUNDS:]:
        msgs.append({'role': 'user', 'content': item['q']})
        msgs.append({'role': 'assistant', 'content': item['a']})
    msgs.append({'role': 'user', 'content': question})
    return msgs
