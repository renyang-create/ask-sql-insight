import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from support import chat
from workbench import checks,create_demo,answer

class Acceptance(unittest.TestCase):
    def test_sql(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'demo.db';create_demo(path);results=checks(path)
            self.assertEqual(results['passed'],results['total'])
            for q in ('2025年每月收入','2025年退款订单数','按地区销售额','商品销量排行'):
                a=answer(path,q);self.assertIn(a['chart']['y_axis'],a['rows'][0]);json.dumps(a)
    def test_chat_protocols(self):
        for provider in ('openai','deepseek','gemini'):
            def mock(req,timeout):
                p=json.loads(req.data);self.assertEqual(timeout,35)
                if provider=='gemini':
                    self.assertEqual(p['contents'][0]['parts'][0]['text'],'hello');self.assertEqual(req.get_header('X-goog-api-key'),'fake');r={'candidates':[{'content':{'parts':[{'text':'ok'}]}}]}
                else:
                    self.assertEqual(req.get_header('Authorization'),'Bearer fake');self.assertEqual(p['messages'][-1]['content'],'hello');r={'choices':[{'message':{'content':'ok'}}]}
                return io.BytesIO(json.dumps(r).encode())
            data={'provider':provider,'model':'demo','key':'fake','messages':[{'role':'user','content':'hello'}]}
            self.assertEqual(chat(data,mock),{'reply':'ok'})
    def test_reject_missing_key(self):
        with self.assertRaises(ValueError):chat({'provider':'openai','model':'demo','key':''})

    def test_reject_oversize_response(self):
        def huge(req,timeout): return io.BytesIO(b' ' * 512001)
        data={'provider':'openai','model':'demo','key':'fake','messages':[{'role':'user','content':'hello'}]}
        with self.assertRaisesRegex(RuntimeError,'过大'):
            chat(data,huge)
