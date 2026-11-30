"""Fixed provider endpoints: user credentials never follow redirects and are not logged."""
import json
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, HTTPRedirectHandler, build_opener

PROVIDERS = {'openai': 'https://api.openai.com/v1/chat/completions', 'deepseek': 'https://api.deepseek.com/chat/completions', 'gemini': 'https://generativelanguage.googleapis.com/v1beta/models/'}
GUIDE = '你是问数的中文客服。问数是本地 SQLite 零售数据演示，支持销售额、全额退款、销量排行和月度收入。解释用法，不虚构订单、政策或查询结果。不请求密码或 API Key。你没有数据库或执行工具。不能确认时请说明。'

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def chat(body, transport=None):
    provider, model, key, messages = (body.get(k) for k in ('provider','model','key','messages'))
    if not isinstance(provider,str) or provider not in PROVIDERS or not isinstance(model,str) or not re.fullmatch(r'[a-zA-Z0-9._:-]{1,100}',model):
        raise ValueError('请选择支持的服务商并输入有效模型 ID。')
    if not isinstance(key,str) or not re.fullmatch(r'[!-~]{1,512}',key):
        raise ValueError('请输入服务商签发的 Key。')
    if not isinstance(messages,list) or not 1 <= len(messages) <= 11 or len(messages)%2 != 1:
        raise ValueError('请发送有效的会话。')
    clean=[]
    for i,m in enumerate(messages):
        role='user' if i%2==0 else 'assistant'
        if not isinstance(m,dict) or role != m.get('role') or not isinstance(m.get('content'),str) or not m['content'].strip() or len(m['content']) > 4000:
            raise ValueError('单条消息须为 1 到 4000 个字符。')
        clean.append({'role':role,'content':m['content']})
    headers={'Content-Type':'application/json'};url=PROVIDERS[provider]
    if provider=='gemini':
        url+=model+':generateContent';headers['x-goog-api-key']=key
        payload={'systemInstruction':{'parts':[{'text':GUIDE}]},'contents':[{'role':'model' if m['role']=='assistant' else 'user','parts':[{'text':m['content']}]} for m in clean]}
    else:
        headers['Authorization']='Bearer '+key
        payload={'model':model,'messages':[{'role':'system','content':GUIDE},*clean]}
    try:
        request=Request(url,json.dumps(payload).encode(),headers)
        with (transport or build_opener(NoRedirect()).open)(request,timeout=35) as response:
            raw = response.read(512_001)
        if len(raw) > 512_000:
            raise RuntimeError('服务商响应过大，请要求一个更简短的回答。')
        data = json.loads(raw)
        if provider=='gemini':
            text=''.join(p.get('text','') for p in data['candidates'][0]['content']['parts'] if not p.get('thought'))
        else:text=data['choices'][0]['message']['content']
        if not isinstance(text,str) or not text.strip():raise KeyError('empty')
        return {'reply':text}
    except HTTPError as e:
        e.close()
        raise RuntimeError(f'服务商返回 HTTP {e.code}；请检查模型、Key、余额或限流。') from None
    except UnicodeDecodeError:
        raise RuntimeError('服务商返回了无效的响应格式。') from None
    except RuntimeError:
        raise
    except (URLError,TimeoutError,OSError,KeyError,IndexError,TypeError,ValueError,AttributeError,RecursionError):
        raise RuntimeError('服务商不可达或未返回可展示的文本。') from None
