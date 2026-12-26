import json
import sqlite3
from app.services.path_rebase import rebase_managed_paths, remember


def test_managed_only(tmp_path):
    c = sqlite3.connect(':memory:')
    c.execute('create table papers(source,file_path)')
    old = 'd:/a/PDFS/x.pdf'
    c.executemany('insert into papers values(?,?)', [('local', old), ('zotero', old), ('local', old+'0')])
    (tmp_path/'pdfs').mkdir()
    (tmp_path/'pdfs/x.pdf').touch()
    assert rebase_managed_paths(c, 'D:\\A\\', tmp_path) == 1
    assert c.execute('select file_path from papers').fetchall() == [(str(tmp_path/'pdfs/x.pdf'),), (old,), (old+'0',)]


def test_posix_rebase_and_traversal(tmp_path):
    c = sqlite3.connect(':memory:')
    c.execute('create table papers(source,file_path)')
    c.execute('create table term_index_assets(file_path)')
    old_root = '/Users/alice/Library/Application Support/PaperLens/data'
    good = f'{old_root}/pdfs/paper.pdf'
    zot = f'{old_root}/pdfs/zotero.pdf'
    trav = f'{old_root}/pdfs/../../etc/passwd'
    wrong_root = '/Users/bob/Library/Application Support/PaperLens/data/pdfs/paper.pdf'
    cache_file = f'{old_root}/cache/index.bin'
    c.executemany(
        'insert into papers values(?,?)',
        [('local', good), ('zotero', zot), ('local', trav), ('local', wrong_root)],
    )
    c.execute('insert into term_index_assets values(?)', (cache_file,))
    (tmp_path / 'pdfs').mkdir()
    (tmp_path / 'pdfs' / 'paper.pdf').touch()
    (tmp_path / 'pdfs' / 'zotero.pdf').touch()
    (tmp_path / 'cache').mkdir()
    (tmp_path / 'cache' / 'index.bin').touch()

    assert rebase_managed_paths(c, old_root, tmp_path) == 2
    assert c.execute('select file_path from papers').fetchall() == [
        (str(tmp_path / 'pdfs' / 'paper.pdf'),),
        (zot,),
        (trav,),
        (wrong_root,),
    ]
    assert c.execute('select file_path from term_index_assets').fetchall() == [
        (str(tmp_path / 'cache' / 'index.bin'),),
    ]


def test_cross_os_remember_legacy_roots(tmp_path):
    c = sqlite3.connect(':memory:')
    c.execute('create table app_settings(key primary key, value)')
    c.execute('create table papers(source,file_path)')
    win_old = r'C:\Users\alice\AppData\Roaming\PaperLens\pdfs\win.pdf'
    mac_old = '/Users/alice/Library/Application Support/PaperLens/data/pdfs/mac.pdf'
    zot_old = '/Users/alice/Zotero/storage/ABCD/keep.pdf'
    c.executemany(
        'insert into papers values(?,?)',
        [('local', win_old), ('local', mac_old), ('zotero', zot_old)],
    )
    (tmp_path / 'pdfs').mkdir()
    (tmp_path / 'pdfs' / 'win.pdf').touch()
    (tmp_path / 'pdfs' / 'mac.pdf').touch()

    remember(c, tmp_path)
    assert c.execute('select file_path from papers').fetchall() == [
        (str(tmp_path / 'pdfs' / 'win.pdf'),),
        (str(tmp_path / 'pdfs' / 'mac.pdf'),),
        (zot_old,),
    ]
    saved = json.loads(c.execute("select value from app_settings where key='last_data_dir'").fetchone()[0])
    assert saved == str(tmp_path)


def test_cross_os_remember_explicit_old_dir(tmp_path):
    c = sqlite3.connect(':memory:')
    c.execute('create table app_settings(key primary key, value)')
    c.execute('create table papers(source,file_path)')
    win_dir = r'D:\PaperLensData'
    c.execute('insert into papers values(?,?)', ('local', r'D:\PaperLensData\pdfs\a.pdf'))
    (tmp_path / 'pdfs').mkdir()
    (tmp_path / 'pdfs' / 'a.pdf').touch()

    remember(c, tmp_path, old=win_dir)
    assert c.execute('select file_path from papers').fetchone()[0] == str(tmp_path / 'pdfs' / 'a.pdf')
