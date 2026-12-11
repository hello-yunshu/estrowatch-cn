import copy, unittest, sys, pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'engine'))
import build
class Validation(unittest.TestCase):
    def setUp(self): self.p=build.read('products'); self.e=build.read('events')
    def test_valid(self): build.validate(self.p,self.e,{})
    def test_duplicate_product(self):
        with self.assertRaises(ValueError): build.validate(self.p+[self.p[0]],self.e,{})
    def test_duplicate_event(self):
        with self.assertRaises(ValueError): build.validate(self.p,self.e+[self.e[0]],{})
    def test_orphan(self):
        self.e[0]['id']='missing'
        with self.assertRaises(ValueError): build.validate(self.p,self.e,{})
    def test_invalid_url(self):
        self.p[0]['url']='javascript:alert(1)'
        with self.assertRaises(ValueError): build.validate(self.p,self.e,{})
    def test_invalid_date(self):
        self.p[0]['date']='2026.02.30'
        with self.assertRaises(ValueError): build.validate(self.p,self.e,{})
    def test_missing_field(self):
        del self.e[0]['eventId']
        with self.assertRaises(ValueError): build.validate(self.p,self.e,{})
