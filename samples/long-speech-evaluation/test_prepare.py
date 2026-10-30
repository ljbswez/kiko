"""Keep printed reading aids out of independently sourced ASR references."""

import unittest
from prepare import AozoraText


class SourceExtractionTests(unittest.TestCase):
    def test_keeps_body_kanji_without_ruby_or_footer(self):
        parser = AozoraText()
        parser.feed('<h1>題名</h1><div class="main_text">私<ruby><rb>権助</rb>'
                    '<rp>（</rp><rt>ごんすけ</rt><rp>）</rp></ruby>です。<br />'
                    '<div>二行目。</div></div><div>入力・校正情報</div>')
        self.assertEqual(parser.lines(), ["私権助です。", "二行目。"])

    def test_html_entities_are_text_not_markup(self):
        parser = AozoraText()
        parser.feed('<div class="main_text">A&amp;B。<br>次です。</div>')
        self.assertEqual(parser.lines(), ["A&B。", "次です。"])


if __name__ == "__main__":
    unittest.main()
