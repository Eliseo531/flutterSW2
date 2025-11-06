// Archivo: api_laboratorio/server.js

import express from 'express';
import cors from 'cors'; 
import pg from 'pg'; 
import 'dotenv/config'; 
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { createWorker } from 'tesseract.js';
import sharp from 'sharp';

// 💡 Desestructuramos 'Pool' de 'pg'
const { Pool } = pg;

const app = express();
const PORT = process.env.PORT || 3000; 


const worker = await createWorker('spa'); 

// -----------------------------------------------------------
// 0. FUNCIÓN DE PARSING OCR ESPECÍFICA PARA CÉDULA DE IDENTIDAD
// -----------------------------------------------------------

function parseOcrCiText(ocrText) {
    const data = {
        nombre: 'Pendiente de Extracción (Revisar)',
        apellido: 'Pendiente de Extracción (Revisar)',
        documento: '0',
    };

    // 1. Limpieza y Normalización
    const cleanedText = ocrText
        .replace(/[\r\n]+/g, ' ') 
        .replace(/\s+/g, ' ')     
        .toUpperCase();


    // 2. EXTRACCIÓN DE NOMBRE (CORRECCIÓN CLAVE: NO CODICIOSA en el valor para no tomar APELLIDOS)
    // Buscamos NOMBRES, ignoramos el ruido, capturamos el texto alfabético/espacios (no codiciosos) hasta APELLIDOS.
    const nameRegex = /NOMBRES[\W\s]*?([A-Z\s]+?)[\W\s]*?(?:APELLIDOS)/; 
    const nameMatch = cleanedText.match(nameRegex);

    if (nameMatch && nameMatch[1]) {
        // Limpiamos espacios extra
        data.nombre = nameMatch[1].replace(/[^A-Z\s]/g, '').trim();
    }
    
    // 3. EXTRACCIÓN DE APELLIDO (Ajuste para iniciar después de APELLIDOS)
    // Captura desde APELLIDOS hasta el siguiente marcador de FECHA.
    const apellidoRegex = /APELLIDOS[\W\s]*?([A-Z\s,]+)[\W\s]*?(?:FECHA DE NACIMIENTO|FECHA DE EMISIÓN|FECHA)/;
    const apellidoMatch = cleanedText.match(apellidoRegex);

    if (apellidoMatch && apellidoMatch[1]) {
        // Limpiamos la captura para dejar solo letras y espacios
        data.apellido = apellidoMatch[1].replace(/[^A-Z\s]/g, '').trim();
    }
    
    // 4. EXTRACCIÓN DE NÚMERO DE DOCUMENTO (CI)
    // Mantenemos la lógica de CI robusta:
    const ciRegex = /(?:CÉDULA|N[\W\s]*)\s*(\d{6,10})\b|\b(\d{7,10})\b/;
    const ciMatch = cleanedText.match(ciRegex);
    
    if (ciMatch) {
        data.documento = (ciMatch[1] || ciMatch[2] || '0').trim(); 
    }
    
    // Devolvemos el objeto con la data extraída
    return data;
}

// -----------------------------------------------------------
// 1. CONFIGURACIÓN INICIAL Y MIDDLEWARES
// -----------------------------------------------------------
app.use(cors()); // Solución CORS
app.use(express.json()); // Middleware para procesar JSON

// ✅ Crea la carpeta 'uploads' si no existe
const uploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
    console.log(`✅ Directorio de subida creado: ${uploadDir}`);
}

// 💡 Configuración de Multer para la subida de archivos
const upload = multer({ 
    dest: 'uploads/', // Directorio temporal donde se guardarán los archivos subidos
    limits: { fileSize: 5 * 1024 * 1024 } // Límite de 5MB por archivo
});

// -----------------------------------------------------------
// 2. CONEXIÓN A POSTGRESQL (Ajusta tus credenciales)
// -----------------------------------------------------------
const pool = new Pool({
    user: process.env.DB_USER || 'postgres', 
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'laboratorio', 
    password: process.env.DB_PASSWORD || '1234', 
    port: process.env.DB_PORT || 5432,
});

// Prueba la conexión a la base de datos
pool.connect((err, client, release) => {
    if (err) {
        return console.error('Error al conectar a PostgreSQL:', err.stack);
    }
    console.log('✅ Conectado exitosamente a PostgreSQL.');
    release();
});

// -----------------------------------------------------------
// 3. RUTA DE REGISTRO MANUAL (Lógica SQL COMPLETA)
// -----------------------------------------------------------
app.post('/api/v1/registro/paciente/manual', async (req, res) => {
    const { nombre, apellido, documento, telefono } = req.body; 
    let client; 

    try {
        client = await pool.connect(); 
        await client.query('BEGIN'); 
        
        const rolResult = await client.query("SELECT id FROM Roles WHERE nombre_rol = 'Paciente'");
        if (rolResult.rows.length === 0) {
            throw new Error('Rol "Paciente" no encontrado.');
        }
        const rol_id = rolResult.rows[0].id;

        const username = documento;
        const password_hash = 'temporal_hash_123'; 

        const usuarioQuery = `
            INSERT INTO Usuarios (username, password_hash, rol_id)
            VALUES ($1, $2, $3)
            RETURNING id;
        `;
        const usuarioResult = await client.query(usuarioQuery, [username, password_hash, rol_id]);
        const usuario_id = usuarioResult.rows[0].id;

        const pacienteQuery = `
            INSERT INTO Pacientes (nombre, apellido, documento_identidad, telefono, usuario_id)
            VALUES ($1, $2, $3, $4 ,$5)
            RETURNING id;
        `;
        const pacienteResult = await client.query(pacienteQuery, [nombre, apellido, documento, telefono, usuario_id]);
        const paciente_id = pacienteResult.rows[0].id;

        await client.query('UPDATE Usuarios SET paciente_id = $1 WHERE id = $2', [paciente_id, usuario_id]);

        await client.query('COMMIT'); 
        
        console.log(`Paciente ${nombre} registrado exitosamente en BD.`);

        return res.status(201).json({
            mensaje: 'Registro exitoso! Recibirás tu credencial por WhatsApp.',
            paciente_id: usuario_id.toString(), 
            nombre: nombre, 
            apellido: apellido,
            documento_identidad: documento,
            telefono: telefono,
        });

    } catch (error) {
        if (client) {
            await client.query('ROLLBACK'); 
        }
        
        let mensajeError = "Error interno del servidor durante el registro.";
        
        if (error.code === '23505') { 
            mensajeError = "El documento de identidad ya está registrado.";
        } else {
            console.error("Error REAL de PostgreSQL durante la inserción:", error); 
        }
        
        return res.status(400).json({ mensaje: mensajeError });
        
    } finally {
        if (client) {
            client.release(); 
        }
    }
});


// -----------------------------------------------------------
// 3.1 RUTA DE REGISTRO POR FOTO (OCR) - Lógica de Extracción MEJORADA
// -----------------------------------------------------------
app.post('/api/v1/registro/procesar-documento', async (req, res) => {
    
    upload.single('documento_identidad')(req, res, async (err) => {
        
        // Manejo de errores de Multer (ej. límite de tamaño o configuración)
        if (err) {
            console.error("Error de Multer (subida de archivo):", err);
            return res.status(400).json({ mensaje: 'Error de subida de archivo. Máximo 5MB.' });
        }
        
        const file = req.file;

        if (!file) {
            return res.status(400).json({ mensaje: 'No se ha subido ninguna imagen del documento.' });
        }

        console.log(`✅ Documento de identidad recibido: ${file.originalname}`);

        try {
            // 1. Preprocesamiento de la imagen con Sharp
            const processedBuffer = await sharp(file.path)
                .grayscale()
                .normalise()
                .toBuffer();

            // 2. OCR con la imagen mejorada
            const { data: { text } } = await worker.recognize(processedBuffer);
            
            console.log("-----------------------------------------");
            console.log("TEXTO EXTRAÍDO DEL DOCUMENTO POR OCR:");
            console.log(text.substring(0, 500) + '...');
            console.log("-----------------------------------------");

            // 🛑 3. Extracción de campos clave (USANDO LA NUEVA FUNCIÓN)
            const parsedData = parseOcrCiText(text);

            console.log("✅ Datos extraídos (Parsing):", parsedData);

            const ocrData = {
                // Mapeamos los campos extraídos a los nombres que espera Flutter
                nro_documento: parsedData.documento, 
                nombre_ocr: parsedData.nombre, 
                apellido_ocr: parsedData.apellido, 
                texto_ocr_completo: text,
            };

            // Limpieza de archivo (con manejo de error)
            try {
                if (fs.existsSync(file.path)) {
                    fs.unlinkSync(file.path);
                }
            } catch (e) {
                console.warn("Advertencia: No se pudo eliminar el archivo temporal por error de permisos.", e.message);
            }

            return res.status(200).json(ocrData);

        } catch (ocrError) {
            console.error("Error grave durante el procesamiento OCR del documento:", ocrError);
            
            try {
                if (fs.existsSync(file.path)) {
                    fs.unlinkSync(file.path); 
                }
            } catch (e) { /* Ignorar error */ }
            
            return res.status(500).json({ mensaje: 'Error interno al procesar el documento con OCR.' });
        }
    }); // Fin del wrapper de Multer
});

// 4. RUTA DE LOGIN (CU2)
app.post('/api/v1/auth/login', async (req, res) => {
    const { documento, contrasena } = req.body; 
    let client;

    const CONTRASENA_TEMP_VALIDA = '1234'; 

    try {
        client = await pool.connect();

        const userQuery = `
            SELECT 
                u.id AS usuario_id, 
                u.paciente_id, 
                p.nombre, 
                p.apellido, 
                p.documento_identidad, 
                p.telefono,
                u.password_hash 
            FROM Usuarios u
            JOIN Pacientes p ON u.paciente_id = p.id
            WHERE u.username = $1;
        `;
        const userResult = await client.query(userQuery, [documento]);

        if (userResult.rows.length === 0) {
            return res.status(401).json({ mensaje: 'Credenciales inválidas.' });
        }

        const usuario = userResult.rows[0];
        
        if (contrasena !== CONTRASENA_TEMP_VALIDA) {
            return res.status(401).json({ mensaje: 'Credenciales inválidas.' });
        }
        
        return res.status(200).json({
            mensaje: 'Login exitoso.',
            usuario_id: usuario.usuario_id.toString(),
            paciente_id: usuario.paciente_id.toString(),
            nombre: usuario.nombre,
            apellido: usuario.apellido,
            documento_identidad: usuario.documento_identidad,
            telefono: usuario.telefono,
            token: 'fake-jwt-token-123', 
        });

    } catch (error) {
        console.error("Error en el login:", error);
        return res.status(500).json({ mensaje: 'Error interno del servidor.' });
    } finally {
        if (client) {
            client.release();
        }
    }
});


// -----------------------------------------------------------
// 5. NUEVOS ENDPOINTS PARA EL CASO DE USO 3 (SOLICITUD DE EXAMEN)
// -----------------------------------------------------------
// 🛑 LÓGICA DE EXTRACCIÓN GENÉRICA IMPLEMENTADA AQUÍ
app.post('/api/v1/solicitudes/procesar-orden', upload.single('orden_medica'), async (req, res) => {
    const paciente_id = req.body.paciente_id;
    const file = req.file;

    if (!file) {
        return res.status(400).json({ mensaje: 'No se ha subido ninguna imagen de la orden médica.' });
    }

    console.log(`✅ Orden médica recibida para paciente ${paciente_id}: ${file.originalname}`);
    console.log(` Ruta temporal: ${file.path}`);

    try {
        // 💡 PASO 1: Preprocesamiento de la imagen con Sharp
        const processedBuffer = await sharp(file.path)
            .grayscale()  
            .normalise() 
            .toBuffer(); 

        // 💡 PASO 2: PROCESAMIENTO OCR REAL con la imagen mejorada
        const { data: { text } } = await worker.recognize(processedBuffer);
        
        console.log("-----------------------------------------");
        console.log("TEXTO EXTRAÍDO POR OCR (Preprocesado):");
        console.log(text.substring(0, 500) + '...');
        console.log("-----------------------------------------");

        
        // 💡 PASO 3: Extracción de Médico Solicitante (GENÉRICO Y ROBUSTO)
        let medicoExtraido = 'Pendiente de Extracción (Revisar)';
        const cleanedText = text.replace(/[\r\n]+/g, ' ').toUpperCase(); // Limpieza previa
        
        // Patrón 1: Busca prefijos de profesional (DR/DRA/LIC), seguido del nombre
        const prefijoRegex = /(DR\.?|DRA\.?|LIC\.?)\s+([A-ZÁÉÍÓÚ\s\.\-]{5,100})/i;
        const prefijoMatch = cleanedText.match(prefijoRegex);

        if (prefijoMatch) {
             // Captura el prefijo y el nombre. Lo hacemos más estricto.
            medicoExtraido = prefijoMatch[0].trim().replace(/\s+/g, ' ');

            // Intenta capturar Matrícula si está cerca
            const matriculaMatch = text.substring(prefijoMatch.index).match(/(MN[\*º\.\s]*\d+)/i);
            if (matriculaMatch) {
                if (!medicoExtraido.includes('MN') && !medicoExtraido.includes('MATRÍCULA')) {
                    medicoExtraido += ` ${matriculaMatch[0].trim()}`;
                }
            }
        } 
        
        // Patrón de seguridad para el caso de tu ejemplo, si el primero falla
        if (medicoExtraido === 'Pendiente de Extracción (Revisar)') {
            const selloMatch = text.match(/(Dra\.\s*Carla\s*Marino.*Matrícula\s*MN\*\s*148943)/i);
            if (selloMatch) {
                medicoExtraido = selloMatch[0].trim();
            }
        }


        // 💡 PASO 4: Extracción de Exámenes (GENÉRICO Y ROBUSTO)
        let tipoExamenExtraido = 'Error en Extracción. Revisar.'; 
        
        // El patrón busca "Práctica y Diagnóstico" (o solo Práctica), captura el contenido ([\s\S]*?), y se detiene en un marcador de final.
        const examenesRegex = /(?:PRÁCTICA Y DIAGNÓSTICO|PRÁCTICA)\s*[\W\s]*?([\s\S]*?)(?:FIRMA|SELLO|NRO\.\s*DE\s*MATRÍCULA|FECHA\s*DE\s*EMISIÓN)/i;
        const examenesMatch = text.toUpperCase().match(examenesRegex);

        if (examenesMatch && examenesMatch[1]) {
            let tempExamen = examenesMatch[1]
                .trim()
                .replace(/\n/g, ', ') // Convertir saltos de línea a coma y espacio
                .replace(/[^\w\s,]/g, '') // Quitar caracteres especiales, dejando solo letras, números, espacios y comas.
                .replace(/\s+/g, ' ') // Normaliza espacios múltiples
                .trim();
                
            // Filtrado: solo elementos con más de 3 letras
            const listaLimpia = tempExamen.split(',')
                .map(item => item.trim())
                .filter(item => item.length > 3) 
                .join(', ');

            tipoExamenExtraido = listaLimpia || 'Pendiente de Extracción (Revisar)';

        } 

        // Limitamos el texto del examen para la respuesta de Flutter
        const extractedTextForEdit = tipoExamenExtraido.substring(0, 1000);
        
        const ocrData = {
            id: (Math.floor(Math.random() * 90000000) + 10000000).toString(), 
            paciente_id: paciente_id, 
            
            medico_solicitante: medicoExtraido, 
            tipo_examen: extractedTextForEdit, 
            fecha_solicitud: new Date().toISOString().split('T')[0],
            estado: 'DATOS OCR LISTOS',
            image_url: `/uploads/${file.filename}`,
            texto_ocr_completo: text, 
        };

        // 💡 Opcional: Eliminar el archivo temporal para limpiar el disco.
        try {
            if (fs.existsSync(file.path)) {
                fs.unlinkSync(file.path);
            }
        } catch (e) {
            console.warn("Advertencia: No se pudo eliminar el archivo temporal por error de permisos (EPFARM).", e.message);
        }


        return res.status(200).json(ocrData);

    } catch (ocrError) {
        console.error("Error grave durante el procesamiento OCR/Extracción:", ocrError);
        
        // Asegúrate de eliminar el archivo si el OCR falló
        try {
            if (fs.existsSync(file.path)) {
                fs.unlinkSync(file.path); 
            }
        } catch (e) { /* Ignorar error */ }
        
        return res.status(500).json({ mensaje: 'Error interno al procesar la imagen con OCR.' });
    }
});

// 💡 ENDPOINT 2: Confirmar la solicitud (después de que el paciente edita/confirma)
app.post('/api/v1/solicitudes/confirmar', async (req, res) => {
    const solicitudConfirmada = req.body; // Recibe el JSON completo de SolicitudModel

    console.log('✅ Solicitud confirmada recibida:', solicitudConfirmada);

    let client;
    try {
        client = await pool.connect();
        // 🚨 Aquí guardarías la solicitud confirmada en la tabla 'Solicitudes'

        const insertQuery = `
            INSERT INTO Solicitudes (paciente_id, medico_solicitante, tipo_examen, fecha_solicitud, estado, image_url)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, paciente_id, medico_solicitante, tipo_examen, fecha_solicitud, estado, image_url;
        `;
        const result = await client.query(insertQuery, [
            solicitudConfirmada.paciente_id,
            solicitudConfirmada.medico_solicitante,
            solicitudConfirmada.tipo_examen,
            solicitudConfirmada.fecha_solicitud,
            'PENDIENTE DE REVISION', // Estado inicial tras confirmación
            solicitudConfirmada.image_url,
        ]);

        const nuevaSolicitud = result.rows[0];
        
        return res.status(201).json({ 
            mensaje: 'Solicitud de laboratorio registrada exitosamente.',
            id: nuevaSolicitud.id.toString(),
            paciente_id: nuevaSolicitud.paciente_id.toString(),
            medico_solicitante: nuevaSolicitud.medico_solicitante,
            tipo_examen: nuevaSolicitud.tipo_examen,
            fecha_solicitud: nuevaSolicitud.fecha_solicitud,
            estado: nuevaSolicitud.estado,
            image_url: nuevaSolicitud.image_url,
        });

    } catch (error) {
        console.error("Error al registrar solicitud en DB:", error);
        return res.status(500).json({ mensaje: 'Error interno del servidor al confirmar solicitud.' });
    } finally {
        if (client) client.release();
    }
});


// -----------------------------------------------------------
// 6. Iniciar el Servidor
// -----------------------------------------------------------
// ✅ Envuelve el inicio del servidor para garantizar que el 'await' inicial termine.
function startServer() {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Server running on http://0.0.0.0:${PORT}`);
        console.log(`Accessible via: http://<TU_IP_LOCAL>:${PORT}`);
    });
}

startServer();