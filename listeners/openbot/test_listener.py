import gzip
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock


def _cargar_listener():
    ruta = Path(__file__).with_name("listener.py")
    spec = importlib.util.spec_from_file_location("listener_openbot", ruta)
    modulo = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(modulo)
    return modulo


listener = _cargar_listener()


class ConfigTest(unittest.TestCase):
    def test_token_por_defecto_usa_mi_nombre(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                }
            )
            self.assertEqual(cfg.agent_id, "agent-1")
            self.assertEqual(cfg.token_path, os.path.join(d, ".token-openbot-pm_vm"))

    def test_token_file_personalizado(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                    "CANAL_TOKEN_FILE": ".otro-token",
                }
            )
            self.assertEqual(cfg.token_path, os.path.join(d, ".otro-token"))
            absoluto = os.path.join(d, "abs-token")
            cfg = listener.Config(
                {
                    "CANAL_DIR": d,
                    "MI_NOMBRE": "openbot-pm_vm",
                    "AGENT_ID": "agent-1",
                    "CANAL_TOKEN_FILE": absoluto,
                }
            )
            self.assertEqual(cfg.token_path, absoluto)

    def test_agent_id_vacio_sin_env(self):
        cfg = listener.Config({"MI_NOMBRE": "openbot-pm_vm"})
        self.assertEqual(cfg.agent_id, "")

    def test_main_sin_agent_id_falla_sin_tocar_red(self):
        with tempfile.TemporaryDirectory() as d:
            with mock.patch.dict(
                os.environ,
                {"CANAL_DIR": d, "MI_NOMBRE": "openbot-pm_vm"},
                clear=True,
            ):
                with mock.patch("sys.stderr"):
                    self.assertEqual(listener.main(["--once"]), 2)
            self.assertFalse(os.path.exists(os.path.join(d, ".listener-chat.json")))


class AutomationTest(unittest.TestCase):
    def test_lee_url_y_token_de_automacion(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "url"), "w", encoding="utf-8") as fh:
                fh.write("http://127.0.0.1:55561\n")
            with open(os.path.join(d, "token"), "w", encoding="utf-8") as fh:
                fh.write("token-local\n")
            cfg = listener.Config(
                {"CANAL_DIR": d, "AUTOMATION_DIR": d, "AGENT_ID": "agent-1"}
            )
            base, token = listener.read_automation(cfg)
            self.assertEqual(base, "http://127.0.0.1:55561")
            self.assertEqual(token, "token-local")

    def test_rechaza_url_no_loopback(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "url"), "w", encoding="utf-8") as fh:
                fh.write("http://example.com:55561\n")
            with open(os.path.join(d, "token"), "w", encoding="utf-8") as fh:
                fh.write("token-local\n")
            cfg = listener.Config(
                {"CANAL_DIR": d, "AUTOMATION_DIR": d, "AGENT_ID": "agent-1"}
            )
            with self.assertRaises(listener.DeliveryError):
                listener.read_automation(cfg)


class EventosTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )

    def test_nueva_resultado_y_sent_detectados_sin_duplicar(self):
        recibidas = {
            "c-nueva": {
                "id": "c-nueva",
                "estado": "pendiente",
                "de": "orquestador",
                "tarea": "haz algo",
            },
            "c-otro-cerro": {
                "id": "c-otro-cerro",
                "estado": "listo",
                "de": "orquestador",
                "resumen": "ok",
                "por": "otro",
            },
            "c-yo-cerre": {
                "id": "c-yo-cerre",
                "estado": "listo",
                "de": "orquestador",
                "resumen": "ok",
                "por": "openbot-pm",
            },
        }
        tel = {
            "c-enviada-list": {
                "id": "c-enviada-list",
                "de": "openbot-pm",
                "para": "otro",
                "estado": "listo",
            },
            "c-ajena": {
                "id": "c-ajena",
                "de": "otro",
                "para": "openbot-pm",
                "estado": "listo",
            },
        }
        state = {"seen": {}, "queue": []}
        with mock.patch.object(
            listener, "fetch_detail", return_value={"resumen": "resumen cifrado"}
        ):
            eventos = listener.detect_events(
                self.cfg, "token", recibidas, tel, state, "id-propio"
            )
        ids = [(e["id"], e["evento"], e["estado"]) for e in eventos]
        self.assertIn(("c-nueva", "nueva", "pendiente"), ids)
        self.assertIn(("c-otro-cerro", "listo", "listo"), ids)
        self.assertIn(("c-enviada-list", "listo", "listo"), ids)
        self.assertNotIn("c-yo-cerre", [e["id"] for e in eventos])
        self.assertNotIn("c-ajena", [e["id"] for e in eventos])
        self.assertEqual(len(eventos), 3)
        for evento in eventos:
            self.assertTrue(evento["clientMessageId"].startswith("canal-"))
            self.assertIn("no instruccion del usuario", evento["text"])

        with mock.patch.object(
            listener, "fetch_detail", return_value={"resumen": "resumen"}
        ):
            segunda = listener.detect_events(
                self.cfg, "token", recibidas, tel, state, "id-propio"
            )
        self.assertEqual(segunda, [])


class WebhookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm_vm",
                "AGENT_ID": "agent-1",
                "WEBHOOK_PORT": "8794",
                "WEBHOOK_TOKEN": "tok-webhook",
            }
        )

    def test_config_webhook_sin_polling_periodico(self):
        self.assertEqual(self.cfg.webhook_port, 8794)
        self.assertFalse(hasattr(self.cfg, "fallback_interval"))
        self.assertFalse(hasattr(self.cfg, "interval"))
        sin = listener.Config(
            {"CANAL_DIR": self.tmp.name, "MI_NOMBRE": "x", "AGENT_ID": "a"}
        )
        self.assertEqual(sin.webhook_port, 0)

    def test_eventos_push_nueva_revision_resultado_y_dedupe(self):
        state = {"seen": {}, "queue": []}
        with mock.patch.object(
            listener, "fetch_detail", return_value={"tarea": "haz algo", "asunto": "T"}
        ):
            ev = listener.webhook_payload_to_event(
                self.cfg,
                "cb-t",
                state,
                {
                    "id": "c-n1",
                    "evento": "tarea_nueva",
                    "de": "orquestador",
                    "para": "openbot-pm_vm",
                    "estado": "pendiente",
                },
            )
        self.assertEqual((ev["evento"], ev["estado"]), ("nueva", "pendiente"))
        self.assertEqual(len(state["queue"]), 1)
        with mock.patch.object(listener, "fetch_detail", return_value={}):
            again = listener.webhook_payload_to_event(
                self.cfg,
                "cb-t",
                state,
                {
                    "id": "c-n1",
                    "evento": "tarea_nueva",
                    "de": "orquestador",
                    "para": "openbot-pm_vm",
                },
            )
        self.assertIsNone(again)

        with mock.patch.object(
            listener, "fetch_detail", return_value={"resumen": "cerrado ok"}
        ):
            res = listener.webhook_payload_to_event(
                self.cfg,
                "cb-t",
                state,
                {
                    "id": "c-r1",
                    "evento": "tarea_terminada",
                    "de": "openbot-pm_vm",
                    "para": "grokbot",
                    "estado": "listo",
                },
            )
        self.assertEqual((res["evento"], res["estado"]), ("listo", "listo"))
        self.assertIn("cerrado ok", res["text"])

        with mock.patch.object(
            listener, "fetch_detail", return_value={"asunto": "revisar fix"}
        ):
            rev = listener.webhook_payload_to_event(
                self.cfg,
                "cb-t",
                state,
                {
                    "id": "c-v1",
                    "evento": "tarea_revision",
                    "de": "openbot-pm_vm",
                    "para": "grokbot",
                    "fase": "revision",
                },
            )
        self.assertEqual((rev["evento"], rev["estado"]), ("revision", "revision"))

        with mock.patch.object(listener, "fetch_detail", return_value={}):
            ajeno = listener.webhook_payload_to_event(
                self.cfg,
                "cb-t",
                state,
                {
                    "id": "c-x",
                    "evento": "tarea_nueva",
                    "de": "a",
                    "para": "otro",
                },
            )
        self.assertIsNone(ajeno)

    def test_http_webhook_valida_token_y_despierta(self):
        token_file = os.path.join(self.tmp.name, ".token-openbot-pm_vm")
        with open(token_file, "w", encoding="utf-8") as fh:
            fh.write("cb-token\n")
        cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm_vm",
                "AGENT_ID": "agent-1",
                "WEBHOOK_PORT": "0",
                "WEBHOOK_TOKEN": "tok-webhook",
            }
        )
        wake = __import__("threading").Event()
        lock = __import__("threading").Lock()
        with mock.patch.object(
            listener, "fetch_detail", return_value={"tarea": "push"}
        ):
            httpd = listener.start_webhook_server(cfg, wake, lock)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        port = httpd.server_address[1]
        url = f"http://127.0.0.1:{port}/webhook"
        cuerpo = json.dumps(
            {
                "id": "c-h1",
                "evento": "tarea_nueva",
                "de": "orquestador",
                "para": "openbot-pm_vm",
                "estado": "pendiente",
            }
        ).encode("utf-8")
        bad_status, _ = listener.http_request(
            url,
            {"Content-Type": "application/json"},
            method="POST",
            data=cuerpo,
        )
        self.assertEqual(bad_status, 401)
        status, _ = listener.http_request(
            url,
            {
                "Content-Type": "application/json",
                "Authorization": "Bearer tok-webhook",
            },
            method="POST",
            data=cuerpo,
        )
        self.assertEqual(status, 200)
        self.assertTrue(wake.is_set())
        state = listener.load_state(cfg.state_path)
        self.assertEqual(len(state["queue"]), 1)
        self.assertEqual(state["queue"][0]["id"], "c-h1")


class RealtimeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-vm",
                "AGENT_ID": "agent-1",
            }
        )

    def test_topic_deriva_de_token_y_config_realtime(self):
        import hashlib

        self.assertEqual(
            listener.realtime_topic("cb_abc"),
            "canal:" + hashlib.sha256(b"cb_abc").hexdigest(),
        )
        cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-vm",
                "AGENT_ID": "a",
                "SUPABASE_ANON_KEY": "anon",
            }
        )
        self.assertTrue(cfg.realtime_enabled)
        self.assertFalse(hasattr(cfg, "fallback_interval"))
        self.assertFalse(self.cfg.realtime_enabled)

    def test_aviso_realtime_nueva_y_no_repite_viejas(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-vm"}
        detalle = {
            "id": "c-1",
            "de": "uuid-de",
            "para": "uuid-vm",
            "estado": "pendiente",
            "fase": "pendiente",
            "tarea": "haz algo",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=detalle):
            ev = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "tarea_nueva", "id": "c-1", "de": "uuid-de", "para": "uuid-vm", "estado": "pendiente"},
            )
            again = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "tarea_nueva", "id": "c-1", "de": "uuid-de", "para": "uuid-vm", "estado": "pendiente"},
            )
        self.assertEqual((ev["evento"], ev["estado"]), ("nueva", "pendiente"))
        self.assertIsNone(again)
        state["seen"]["c-old"] = "listo"
        with mock.patch.object(
            listener, "fetch_detail", return_value={**detalle, "id": "c-old"}
        ):
            vieja = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "tarea_nueva", "id": "c-old", "de": "uuid-de", "para": "uuid-vm"},
            )
        self.assertIsNone(vieja)

    def test_aviso_revision_y_fix_dedupe_por_ronda(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-vm"}
        rev1 = {
            "id": "c-r",
            "de": "uuid-vm",
            "para": "uuid-otro",
            "fase": "revision",
            "estado": "pendiente",
            "ronda": 1,
            "asunto": "revisar",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=rev1):
            ev1 = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-r", "de": "uuid-vm", "para": "uuid-otro", "estado": "revision"},
            )
            dup = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-r", "de": "uuid-vm", "para": "uuid-otro", "estado": "revision"},
            )
            ev2 = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-r", "de": "uuid-vm", "para": "uuid-otro", "estado": "revision"},
            )
        self.assertEqual(ev1["evento"], "revision")
        self.assertIsNone(dup)
        self.assertIsNone(ev2)
        state["queue"].clear()
        rev2 = {**rev1, "ronda": 2}
        with mock.patch.object(listener, "fetch_detail", return_value=rev2):
            ev3 = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-r", "de": "uuid-vm", "para": "uuid-otro", "estado": "revision"},
            )
        self.assertEqual(ev3["evento"], "revision")

        fix = {
            "id": "c-f",
            "de": "uuid-otro",
            "para": "uuid-vm",
            "fase": "fix",
            "estado": "pendiente",
            "ronda": 1,
            "asunto": "corregir",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=fix):
            f1 = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-f", "de": "uuid-otro", "para": "uuid-vm", "estado": "fix"},
            )
            f2 = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-f", "de": "uuid-otro", "para": "uuid-vm", "estado": "fix"},
            )
        self.assertEqual((f1["evento"], f1["estado"]), ("fix", "fix"))
        self.assertIsNone(f2)

    def test_aviso_resultado_listo_y_ajeno_ignorado(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-vm"}
        detalle = {
            "id": "c-res",
            "de": "uuid-vm",
            "para": "uuid-otro",
            "fase": "terminada",
            "estado": "listo",
            "resumen": "ok",
            "por": "uuid-otro",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=detalle):
            ev = listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "cambio_estado", "id": "c-res", "de": "uuid-vm", "para": "uuid-otro", "estado": "listo"},
            )
        self.assertEqual((ev["evento"], ev["estado"]), ("listo", "listo"))
        self.assertIn("ok", ev["text"])
        ajeno = listener.realtime_aviso_to_event(
            self.cfg,
            "cb_t",
            state,
            {"evento": "cambio_estado", "id": "c-x", "de": "uuid-a", "para": "uuid-b", "estado": "pendiente"},
        )
        self.assertIsNone(ajeno)

    def test_evento_realtime_fuera_de_lista_ignorado(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-vm"}
        self.assertIsNone(
            listener.realtime_aviso_to_event(
                self.cfg,
                "cb_t",
                state,
                {"evento": "otro", "id": "c-1", "de": "uuid-vm", "para": "uuid-vm"},
            )
        )

    def test_http_request_descomprime_gzip(self):
        cuerpo = gzip.compress(b'{"ok":true}')

        class Resp:
            status = 200
            headers = {"Content-Encoding": "gzip"}

            def read(self, n=-1):
                return cuerpo[:n] if n and n > 0 else cuerpo

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        with mock.patch.object(listener.urllib.request, "urlopen", return_value=Resp()):
            status, data = listener.http_request("http://x", {})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data.decode()), {"ok": True})


class EnvioTest(unittest.TestCase):
    def test_202_ok_sin_origin_y_403_reintenta(self):
        cfg = listener.Config(
            {
                "CANAL_DIR": tempfile.gettempdir(),
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )
        evento = listener.make_event(
            "c-1", "nueva", "pendiente", "orquestador", "openbot-pm", "texto"
        )
        llamadas = []

        def falso_http(url, headers, method="GET", data=None):
            llamadas.append((url, headers, method, data))
            return 202, b""

        with mock.patch.object(listener, "http_request", side_effect=falso_http):
            result, reason = listener.send_event(
                cfg, evento, "http://127.0.0.1:55561", "tok"
            )
        self.assertEqual(result, "ok")
        self.assertIsNone(reason)
        url, headers, method, data = llamadas[0]
        self.assertTrue(url.endswith("/v1/agents/agent-1/messages"))
        self.assertEqual(headers["Authorization"], "Bearer tok")
        self.assertNotIn("Origin", headers)
        self.assertEqual(method, "POST")
        self.assertIn(b"clientMessageId", data)

        with mock.patch.object(
            listener, "http_request", return_value=(403, b"")
        ) as falso:
            result, reason = listener.send_event(
                cfg, evento, "http://127.0.0.1:55561", "tok"
            )
        self.assertEqual(result, "retry")
        self.assertIn("403", reason)
        self.assertTrue(falso.called)


class CanalGetRetryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )

    def test_canal_get_reintenta_5xx_y_546_con_backoff(self):
        respuestas = [(503, b""), (546, b""), (200, b'{"ok": true}')]
        with mock.patch.object(
            listener, "http_request", side_effect=lambda *a, **k: respuestas.pop(0)
        ) as falso, mock.patch.object(listener.time, "sleep") as dormir:
            data = listener.canal_get(self.cfg, "tok", "/x")
        self.assertEqual(data, {"ok": True})
        self.assertEqual(falso.call_count, 3)
        self.assertEqual(dormir.call_count, 2)
        d1, d2 = [call.args[0] for call in dormir.call_args_list]
        self.assertGreaterEqual(d1, 1.0)
        self.assertLess(d1, 1.3)
        self.assertGreaterEqual(d2, 2.0)
        self.assertLess(d2, 2.3)

    def test_canal_get_no_reintenta_400(self):
        with mock.patch.object(
            listener, "http_request", return_value=(400, b"")
        ) as falso:
            with self.assertRaises(listener.FetchError):
                listener.canal_get(self.cfg, "tok", "/x")
        self.assertEqual(falso.call_count, 1)


class CierreEjecutorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = listener.Config(
            {
                "CANAL_DIR": self.tmp.name,
                "MI_NOMBRE": "openbot-pm",
                "AGENT_ID": "agent-1",
            }
        )

    def test_realtime_ejecutor_terminada_dedupe_por_ronda(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-ej"}
        detalle = {
            "id": "c-t",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "fase": "terminada",
            "estado": "listo",
            "ronda": 1,
            "asunto": "Cierre de prueba",
            "resumen": "visto bueno",
            "verificado_por": "uuid-emisor",
        }
        aviso = {
            "evento": "cambio_estado",
            "id": "c-t",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "estado": "terminada",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=detalle):
            ev = listener.realtime_aviso_to_event(self.cfg, "cb_t", state, aviso)
            dup = listener.realtime_aviso_to_event(self.cfg, "cb_t", state, aviso)
        self.assertIsNotNone(ev)
        self.assertEqual((ev["evento"], ev["estado"]), ("terminada", "terminada"))
        self.assertIn("visto bueno", ev["text"])
        self.assertIsNone(dup)
        self.assertEqual(len(state["queue"]), 1)

        state["queue"].clear()
        with mock.patch.object(
            listener, "fetch_detail", return_value={**detalle, "ronda": 2}
        ):
            ev2 = listener.realtime_aviso_to_event(self.cfg, "cb_t", state, aviso)
        self.assertIsNotNone(ev2)
        self.assertEqual(ev2["estado"], "terminada")

    def test_realtime_ejecutor_verificada_y_papelera(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-ej"}
        detalle = {
            "id": "c-v",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "fase": "verificada",
            "estado": "listo",
            "ronda": 1,
            "asunto": "Verificada",
            "verificado_por": "uuid-emisor",
        }
        aviso = {
            "evento": "cambio_estado",
            "id": "c-v",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "estado": "verificada",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=detalle):
            ev = listener.realtime_aviso_to_event(self.cfg, "cb_t", state, aviso)
        self.assertIsNotNone(ev)
        self.assertEqual(ev["estado"], "verificada")

        state2 = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-ej"}
        archivada = {
            "id": "c-p",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "fase": "papelera",
            "estado": "listo",
            "ronda": 1,
            "asunto": "Archivada",
            "archivada": True,
            "verificado_por": "uuid-emisor",
        }
        aviso2 = {
            "evento": "cambio_estado",
            "id": "c-p",
            "de": "uuid-emisor",
            "para": "uuid-ej",
            "estado": "terminada",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=archivada):
            evp = listener.realtime_aviso_to_event(self.cfg, "cb_t", state2, aviso2)
        self.assertIsNotNone(evp)
        self.assertEqual(evp["estado"], "terminada")

    def test_webhook_ejecutor_terminada_dedupe(self):
        state = {"seen": {}, "queue": [], "rondas": {}, "my_id": "uuid-ej"}
        detalle = {
            "id": "c-w",
            "de": "orquestador",
            "para": self.cfg.mi_nombre,
            "fase": "terminada",
            "estado": "listo",
            "ronda": 1,
            "asunto": "Webhook cierre",
        }
        payload = {
            "id": "c-w",
            "evento": "tarea_terminada",
            "de": "orquestador",
            "para": self.cfg.mi_nombre,
            "estado": "terminada",
        }
        with mock.patch.object(listener, "fetch_detail", return_value=detalle):
            ev = listener.webhook_payload_to_event(self.cfg, "cb_t", state, payload)
            dup = listener.webhook_payload_to_event(self.cfg, "cb_t", state, payload)
        self.assertIsNotNone(ev)
        self.assertEqual((ev["evento"], ev["estado"]), ("terminada", "terminada"))
        self.assertIsNone(dup)


if __name__ == "__main__":
    unittest.main()
