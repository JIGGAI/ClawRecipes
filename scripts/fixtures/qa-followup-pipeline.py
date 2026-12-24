"""Independent follow-up: discovery must recover before selecting ticket paths."""
import importlib.util
import sys
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("baseline_pipeline",Path(__file__).with_name("pipeline-corrections.py"))
base=importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
ROOT,sync=base.ROOT,base.sync

class DiscoveryRecovery(base.Pipeline):
    def test_sync_recovers_interrupted_last_ticket_move_before_discovery(self):
        before=self.ticket.read_bytes().decode()
        after=before.replace("Status: testing","Status: done")
        target=ROOT / "work/done" / self.ticket.name
        journal=ROOT / "shared-context/.ticket-transition-journal.json"
        journal.write_text(base.json.dumps({"contract":"ticket-transition-journal-v1",
            "source":str(self.ticket.relative_to(ROOT)),"target":str(target.relative_to(ROOT)),
            "before":before,"after":after,"mode":self.ticket.stat().st_mode & 0o7777}))
        self.ticket.write_text(after)
        self.ticket.rename(target)
        with patch.object(sys,"argv",["sync","--root",str(ROOT)]), \
             patch.object(sync,"process_ticket",return_value=None) as process:
            self.assertEqual(sync.main(),0)
        self.assertTrue(self.ticket.exists(),"sync reported success without recovering its only interrupted ticket")
        self.assertEqual(self.ticket.read_bytes().decode(),before)
        self.assertFalse(journal.exists())
        process.assert_called_once()

if __name__=="__main__": base.unittest.main(verbosity=2)
