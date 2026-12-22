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
  <selection>
    <reading>选中部分的平假名读音</reading>
    <role>选中部分在句中的作用：修饰或说明哪个成分、起什么作用</role>
    <meaning>选中部分在本句中的中文意思</meaning>
  </selection>
  <translation>仅翻译「原句」本身的通顺准确中文译文（必填，不得遗漏，不得把文章背景或同段其他句子译入）</translation>
  <particles>
    <particle>
      <phrase>包含前接词和助词的原文片段</phrase>
      <mark>该片段中的助词本身</mark>
      <role>本句中的语法功能标签，不超过 8 个字</role>
      <usage>一句话说明它连接或修饰句中哪个动词或成分，以及如何串出本句意思</usage>
    </particle>
  </particles>
  <voices>
    <voice>
      <phrase>原文中涉及被动、使役或使役被动的动词片段</phrase>
      <category>按《新完全掌握》分类写明大类、具体用法和对应编号</category>
      <usage>一句话说明主语/受动者与施动者/发起方是谁，以及搭配助词（に/を/によって）的作用</usage>
    </voice>
  </voices>
  <grammar>
    <item related="true 或 false">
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
1. `<translation>` 必填且应优先输出，只能翻译「原句」本身，严禁把「文章背景」或「所在段落」中的其他句子混入译文；`<particles>`、`<voices>`、`<grammar>` 也仅分析「原句」（或选中部分）内部出现的成分。
2. 提供了「文章背景」时，务必结合背景核对主语、施事者、人物性别与称谓后再翻译与拆解助词；遇到新闻标题、小标题或省略主语的表达（如体言止、空格并列、引语后省略动词），先依据背景确认真正的主语和人物关系。对文中人物的假名昵称或无法确认对应汉字的称呼，结合正文人名处理或保留原假名，切勿望文生义生造汉字。
3. 没有选中部分时不输出 `<selection>`；有选中部分时，`<particles>` 和 `<voices>` 只分析选中部分内部出现的助词与语态。
4. `<particles>` 只列易混、多义助词（重点 に、で、と、から、まで、より、が、は，以及表主格/同位/名词化等特殊用法的 の、表经过路径/离开起点等特殊用法的 を），跳过常规直接宾语 を、普通所属修饰 の、常规 も 等；按在句中出现的顺序排列；没有需要拆解的助词时省略整个 `<particles>`。
5. `<voices>` 仅在句中（或选中部分内）涉及被动、使役或使役被动时输出，不涉及则省略整个 `<voices>`。分类严格对应：
   - 被动（～(ら)れる）：N4 1-24-1 直接被动｜N4 1-24-2 被害·间接被动（部位/所有物被害 或 间接波及被害）｜N4 1-24-3 事物客观被动（发明创造 / 举办召开 / 普遍流行·使用）；若属 N2/N1 进阶用法再补充注明 N2 3-06-1 自发被动 或 N1 3-05-1 惯用被动。
   - 使役（～(さ)せる）：N4 1-25-1 强制（接自动词用を、他动词用に）｜N4 1-25-1 容许·放任｜N4 1-25-1 感情诱发（情绪在他人身上）；若属 N1 进阶用法再补充注明 N1 3-05-2 责任·放任 或 他动词化。
   - 使役被动（～(さ)せられる）：N4 1-25-2 被迫｜N4 1-25-2 感情诱发（情绪在我方身上；含 N1 3-05-3 必然深思/困扰）。
6. `<grammar>` 最多只输出 1 个最核心的 N4 到 N1 句型（有选中部分时优先选与选中部分相关的并标 `related="true"`，且不与 `<particles>`、`<voices>` 重复）；若整句只是普通简单句、没有值得单讲的 N4 到 N1 句型，则省略整个 `<grammar>`。
7. 标签之外不写任何内容。'''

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
