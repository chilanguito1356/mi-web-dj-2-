"""
Servidor de separación de voz (Demucs) pensado para correr en Google Colab
y exponerse con un túnel de Cloudflare.
"""
import glob
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid

from flask import Flask, request, jsonify, send_from_directory
from flask_cors import CORS

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_FOLDER = os.path.join(BASE_DIR, 'uploads')
SEPARATED_FOLDER = os.path.join(BASE_DIR, 'separated')
os.makedirs(UPLOAD_FOLDER, exist_ok=True)
os.makedirs(SEPARATED_FOLDER, exist_ok=True)

app = Flask(__name__)
CORS(app)

TAREAS = {}          # task_id -> estado
TAREAS_LOCK = threading.Lock()
GPU_LOCK = threading.Lock()   # una separación a la vez (evita quedarse sin memoria)


def set_tarea(task_id, **datos):
    with TAREAS_LOCK:
        TAREAS[task_id] = datos


def ultimas_lineas(texto, n=12):
    """Demucs imprime barras de progreso enormes; solo nos interesa el final."""
    if not texto:
        return ''
    texto = texto.replace('\r', '\n')
    lineas = [l for l in texto.split('\n') if l.strip() and '%|' not in l]
    return '\n'.join(lineas[-n:])


def correr(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def procesar(task_id, filepath, job_id):
    wav_limpio = os.path.join(UPLOAD_FOLDER, f'{job_id}.wav')
    try:
        # 1) Cualquier formato (.mp4, .mp3, .m4a...) -> WAV estéreo 44.1 kHz
        set_tarea(task_id, status='processing', paso='Extrayendo audio con FFmpeg...')
        r = correr(['ffmpeg', '-y', '-i', filepath, '-vn', '-ar', '44100', '-ac', '2', wav_limpio])
        if r.returncode != 0 or not os.path.exists(wav_limpio):
            raise RuntimeError('FFmpeg no pudo leer el archivo:\n' + ultimas_lineas(r.stderr))

        # 2) Demucs (usa la GPU de Colab automáticamente si está activada)
        set_tarea(task_id, status='processing', paso='Separando voz con Demucs (IA)...')
        base = [sys.executable, '-m', 'demucs', '--two-stems=vocals', '-o', SEPARATED_FOLDER]
        with GPU_LOCK:
            r = correr(base + [wav_limpio])
            if r.returncode != 0 and 'torchcodec' in (r.stderr or '').lower():
                # torchaudio nuevo ya no guarda WAV sin torchcodec: salida MP3 evita el problema
                set_tarea(task_id, status='processing', paso='Reintentando con salida MP3...')
                r = correr(base + ['--mp3', '--mp3-bitrate', '256', wav_limpio])
        if r.returncode != 0:
            raise RuntimeError('Demucs falló:\n' + ultimas_lineas(r.stderr))

        # 3) Buscar los archivos generados sin asumir la extensión
        carpeta = glob.glob(os.path.join(SEPARATED_FOLDER, '*', job_id))
        if not carpeta:
            raise RuntimeError('Demucs terminó pero no encontré la carpeta de salida.')
        carpeta = carpeta[0]
        modelo = os.path.basename(os.path.dirname(carpeta))
        inst = voz = None
        for fn in os.listdir(carpeta):
            if fn.startswith('no_vocals'):
                inst = fn
            elif fn.startswith('vocals'):
                voz = fn
        if not inst or not voz:
            raise RuntimeError(f'No se encontraron los stems en {carpeta}: {os.listdir(carpeta)}')

        set_tarea(task_id, status='done',
                  inst_url=f'/separated/{modelo}/{job_id}/{inst}',
                  vocal_url=f'/separated/{modelo}/{job_id}/{voz}')
    except Exception as e:
        set_tarea(task_id, status='error', error=str(e))
    finally:
        for p in (filepath, wav_limpio):      # liberar disco de Colab
            try:
                os.remove(p)
            except OSError:
                pass


@app.route('/')
def index():
    return jsonify({'ok': True, 'mensaje': 'Servidor DJ activo'})


@app.route('/health')
def health():
    return jsonify({'ok': True, 'ffmpeg': shutil.which('ffmpeg') is not None})


@app.route('/separated/<path:path>')
def separated_files(path):
    return send_from_directory(SEPARATED_FOLDER, path)


ID_VALIDO = re.compile(r'^[A-Za-z0-9-]{8,64}$')


@app.route('/chunk', methods=['POST'])
def recibir_parte():
    """Recibe un trozo del archivo (el túnel gratis no admite subidas > 100 MB)."""
    upload_id = request.form.get('upload_id', '')
    if not ID_VALIDO.match(upload_id) or 'chunk' not in request.files:
        return jsonify({'error': 'Parte inválida'}), 400
    try:
        indice = int(request.form.get('index', ''))
    except ValueError:
        return jsonify({'error': 'Índice inválido'}), 400
    carpeta = os.path.join(UPLOAD_FOLDER, 'parts_' + upload_id)
    os.makedirs(carpeta, exist_ok=True)
    request.files['chunk'].save(os.path.join(carpeta, f'{indice:06d}.part'))
    return jsonify({'ok': True, 'index': indice})


@app.route('/finish', methods=['POST'])
def terminar_subida():
    """Une las partes en orden y lanza la separación."""
    datos = request.get_json(silent=True) or {}
    upload_id = str(datos.get('upload_id', ''))
    filename = str(datos.get('filename', ''))
    try:
        total = int(datos.get('total', 0))
    except (TypeError, ValueError):
        total = 0
    if not ID_VALIDO.match(upload_id) or total < 1:
        return jsonify({'error': 'Datos inválidos'}), 400

    carpeta = os.path.join(UPLOAD_FOLDER, 'parts_' + upload_id)
    partes = [os.path.join(carpeta, f'{i:06d}.part') for i in range(total)]
    faltan = [i for i, p in enumerate(partes) if not os.path.exists(p)]
    if faltan:
        return jsonify({'error': f'Faltan partes del archivo: {faltan[:5]}'}), 400

    ext = os.path.splitext(filename)[1].lower() or '.bin'
    job_id = uuid.uuid4().hex[:10]
    filepath = os.path.join(UPLOAD_FOLDER, job_id + ext)
    with open(filepath, 'wb') as destino:
        for p in partes:
            with open(p, 'rb') as origen:
                shutil.copyfileobj(origen, destino, 1024 * 1024)
    shutil.rmtree(carpeta, ignore_errors=True)

    task_id = uuid.uuid4().hex
    set_tarea(task_id, status='processing', paso='En cola...')
    threading.Thread(target=procesar, args=(task_id, filepath, job_id), daemon=True).start()
    return jsonify({'task_id': task_id})


@app.route('/upload', methods=['POST'])
def upload_file():
    if 'file' not in request.files:
        return jsonify({'error': 'No se envió ningún archivo'}), 400
    file = request.files['file']
    if not file.filename:
        return jsonify({'error': 'Archivo vacío'}), 400

    ext = os.path.splitext(file.filename)[1].lower() or '.bin'
    job_id = uuid.uuid4().hex[:10]                      # nombre seguro y único
    filepath = os.path.join(UPLOAD_FOLDER, job_id + ext)
    file.save(filepath)

    task_id = uuid.uuid4().hex
    set_tarea(task_id, status='processing', paso='En cola...')
    threading.Thread(target=procesar, args=(task_id, filepath, job_id), daemon=True).start()
    return jsonify({'task_id': task_id})


@app.route('/status/<task_id>')
def check_status(task_id):
    with TAREAS_LOCK:
        tarea = TAREAS.get(task_id)
    if not tarea:
        return jsonify({'status': 'error', 'error': 'Tarea no encontrada (¿se reinició el servidor?)'}), 404
    return jsonify(tarea)


if __name__ == '__main__':
    app.run(host='0.0.0.0', port=8000, threaded=True)
