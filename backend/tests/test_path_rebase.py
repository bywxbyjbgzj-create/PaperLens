import sqlite3
from app.services.path_rebase import rebase_managed_paths


def test_managed_only(tmp_path):
    c = sqlite3.connect(':memory:')
    c.execute('create table papers(source,file_path)')
    old = 'd:/a/PDFS/x.pdf'
    c.executemany('insert into papers values(?,?)', [('local', old), ('zotero', old), ('local', old+'0')])
    (tmp_path/'pdfs').mkdir()
    (tmp_path/'pdfs/x.pdf').touch()
    assert rebase_managed_paths(c, 'D:\\A\\', tmp_path) == 1
    assert c.execute('select file_path from papers').fetchall() == [(str(tmp_path/'pdfs/x.pdf'),), (old,), (old+'0',)]
