"""The user's own conversations by what was said in them (platform design §171): a conversation's requests replaced as
it reads now, removed when it is deleted, found by a word of the user's or of the answer, in English or Chinese, each
placed by its entry; and no other kind's search reaches them."""

from raqs.conversation_turns import KIND, ConversationTurns, TurnAdapter
from raqs.service import ConversationTurnsSync


def turn(root, entry, said, answer, answer_entry=None, at=1.0):
    return {"root": root, "entry": entry, "answer_entry": answer_entry, "said": said, "answer": answer, "at": at}


def test_a_conversation_is_replaced_as_it_reads_now_and_removed_when_deleted(app):
    turns = ConversationTurns(app.store)
    body = ConversationTurnsSync(updated=10, turns=[turn("r1", "4", "Compare momentum windows", "The 60-day window beat the 20-day after costs.", "9")])
    turns.sync("41", body.updated, [item.model_dump() for item in body.turns])
    turns.sync("42", 11, [turn("r1", "3", "反转因子在小盘股上怎么样", "五日反转在小盘股上扣费后仍为正。", "7")])
    assert turns.taken() == {"41": 10, "42": 11}
    found = turns.search(app.retrieval, "momentum after costs")
    assert [item["conversation"] for item in found["turns"]] == ["41"]
    assert found["turns"][0]["entry"] == "4" and found["turns"][0]["answer_entry"] == "9"
    turns.sync("41", 12, [turn("r2", "12", "Read the turnover note", "Turnover was 18% a month.", "15")])
    assert turns.taken()["41"] == 12
    assert turns.search(app.retrieval, "momentum windows")["turns"] == [], "what the conversation no longer holds is gone from the index"
    assert [item["entry"] for item in turns.search(app.retrieval, "turnover")["turns"]] == ["12"]
    turns.remove("41")
    assert "41" not in turns.taken()
    assert turns.search(app.retrieval, "turnover")["turns"] == []
    assert not app.store.db.execute("SELECT 1 FROM retrieval_docs WHERE kind=? AND id LIKE '41/%'", (KIND,)).fetchall(), "a deleted conversation leaves the index at the next search"


def test_found_by_the_users_words_or_the_answer_in_either_language_within_the_conversations_given(app):
    turns = ConversationTurns(app.store)
    turns.sync("50", 1, [turn("r1", "2", "反转因子在小盘股上怎么样", "五日反转在小盘股上扣费后仍为正。", "5")])
    turns.sync("51", 1, [turn("r1", "2", "Which window for momentum?", "Long: momentum decays within a month (p. 4).", "6")])
    chinese = turns.search(app.retrieval, "小盘股 反转")
    assert [item["conversation"] for item in chinese["turns"]] == ["50"]
    assert chinese["turns"][0]["matched"]["in"] in ("said", "answer")
    answer = turns.search(app.retrieval, "decays within a month")
    assert answer["turns"][0]["conversation"] == "51" and answer["turns"][0]["matched"] == {"in": "answer", "text": "Long: momentum decays within a month (p. 4)."}
    assert turns.search(app.retrieval, "momentum", conversations=["50"])["turns"] == [], "only the conversations given are searched"
    assert turns.search(app.retrieval, "momentum", conversations=[])["turns"] == []


def test_the_kind_is_its_own(app):
    turns = ConversationTurns(app.store)
    turns.sync("60", 1, [turn("r1", "2", "Momentum crash note", "Momentum crashed in 2009.")])
    turns.search(app.retrieval, "momentum")
    assert TurnAdapter(app.store).kind == "turn"
    for kinds in [("source",), ("output",), ("study",), ("file",), ("episode",), ("memory",)]:
        assert app.retrieval.search(kinds, "momentum crashed")["matches"] == [], f"{kinds} does not reach the user's conversations"
