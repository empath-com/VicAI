import os, tempfile, logging, uuid
from io import BytesIO
from typing import List
import boto3, pymupdf

from langchain_postgres import PGVector
from langchain_core.documents import Document
from langchain_aws import BedrockEmbeddings
from langchain_experimental.text_splitter import SemanticChunker
from langchain.indexes import SQLRecordManager, index

# Setup logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Initialize the S3 client
s3 = boto3.client('s3')

EMBEDDING_BUCKET_NAME = os.environ["EMBEDDING_BUCKET_NAME"]

def document_source(file_key: str) -> str:
    """
    The vectorstore 'source' (record manager group id) for a document's chunks.
    store_doc_chunks derives the same value from the per-page text files.
    """
    return f"s3://{EMBEDDING_BUCKET_NAME}/{file_key}"

def has_embeddings(record_manager: SQLRecordManager, file_key: str) -> bool:
    return len(record_manager.list_keys(group_ids=[document_source(file_key)])) > 0

def remove_document_embeddings(
    file_key: str,
    vectorstore: PGVector,
    record_manager: SQLRecordManager
) -> None:
    """Delete all chunks of a removed document from the vectorstore."""
    bucket = os.environ.get("BUCKET")
    if bucket:
        try:
            # The file was replaced (deleted and re-uploaded under the same name)
            s3.head_object(Bucket=bucket, Key=file_key)
            logger.info("Removed document exists again in S3; keeping its embeddings.")
            return
        except s3.exceptions.ClientError:
            pass
    keys = record_manager.list_keys(group_ids=[document_source(file_key)])
    if keys:
        vectorstore.delete(ids=keys)
        record_manager.delete_keys(keys)
    logger.info(f"Removed {len(keys)} embeddings for deleted document.")

def extract_txt(
    bucket: str, 
    file_key: str
) -> str:
    """
    Extract text from a file stored in an S3 bucket.
    
    Args:
    bucket (str): The name of the S3 bucket.
    file_key (str): The key of the file in the S3 bucket.
    
    Returns:
    str: The extracted text.
    """
    with tempfile.NamedTemporaryFile(delete=False) as tmp_file:
        s3.download_fileobj(bucket, file_key, tmp_file)
        tmp_file_path = tmp_file.name

    try:
        with open(tmp_file_path, 'r', encoding='utf-8') as file:
            text = file.read()
    finally:
        os.remove(tmp_file_path)

    return text

def get_ingestion_status(patient_id: str, file_path: str, connection) -> str:
    """
    Retrieves the current ingestion status of a file.
    
    Args:
        patient_id (str): The patient ID associated with the file.
        file_path (str): The full file path stored in the database.
    
    Returns:
        str: The current ingestion status ("completed", "processing", "error", or None).
    """
    if connection is None:
        logger.error("Database connection failed. Unable to retrieve ingestion status.")
        return None

    try:
        cur = connection.cursor()

        select_query = "SELECT ingestion_status FROM patient_data WHERE patient_id = %s AND filepath = %s;"

        cur.execute(select_query, (patient_id, file_path))
        result = cur.fetchone()
        connection.commit()
        cur.close()
        return result[0] if result else None

    except Exception as e:
        if cur:
            cur.close()
        connection.rollback()
        logger.error(f"Error retrieving ingestion status for the file: {e}")
        return None

def update_ingestion_status(patient_id: str, file_path: str, status: str, connection):
    """
    Updates the ingestion_status of a file in the patient_data table.

    Args:
        patient_id (str): The patient ID associated with the file.
        file_path (str): The full file path stored in the database.
        status (str): The status to update ('completed' or 'error').
    """
    if connection is None:
        logger.error("Database connection failed. Unable to update ingestion status.")
        return

    try:
        cur = connection.cursor()

        # Retrieve the current ingestion status
        select_query = "SELECT ingestion_status FROM patient_data WHERE patient_id = %s AND filepath = %s;"
        cur.execute(select_query, (patient_id, file_path))
        result = cur.fetchone()

        if result and result[0] == "completed":
            logger.info(f"Ingestion status for the file is already 'completed'. Skipping update.")
            connection.commit()
            cur.close()
            return

        update_query = """
        UPDATE "patient_data"
        SET ingestion_status = %s
        WHERE patient_id = %s
        AND filepath = %s;
        """
        cur.execute(update_query, (status, patient_id, file_path))
        connection.commit()
        cur.close()

        logger.info(f"Ingestion status for the file updated to '{status}' for the patient.")

    except Exception as e:
        if cur:
            cur.close()
        connection.rollback()
        logger.error(f"Error updating ingestion status for patient for the file: {e}")
        raise

def store_doc_texts(
    bucket: str, 
    group: str, 
    patient: str,
    filename: str, 
    output_bucket: str
) -> List[str]:
    """
    Store the text of each page of a document in an S3 bucket.
    
    Args:
    bucket (str): The name of the S3 bucket containing the document.
    group (str): The group ID folder in the S3 bucket.
    patient (str): The patient name and ID folder within the group.
    filename (str): The name of the document file.
    output_bucket (str): The name of the S3 bucket for storing the extracted text.
    
    Returns:
    List[str]: A list of keys for the stored text files in the output bucket.
    """
    with tempfile.NamedTemporaryFile(delete=False) as tmp_file:
        s3.download_file(bucket, f"{group}/{patient}/documents/{filename}", tmp_file.name)
        file_name, file_type = filename.rsplit('.', 1)
        doc = pymupdf.open(tmp_file.name, filetype=file_type)
        
        with BytesIO() as output_buffer:
            for page_num, page in enumerate(doc, start=1):
                text = page.get_text().encode("utf8")
                output_buffer.write(text)
                output_buffer.write(bytes((12,)))
                
                page_output_key = f'{group}/{patient}/documents/{filename}_page_{page_num}.txt'
                
                with BytesIO(text) as page_output_buffer:
                    s3.upload_fileobj(page_output_buffer, output_bucket, page_output_key)

        os.remove(tmp_file.name)

    return [f'{group}/{patient}/documents/{filename}_page_{page_num}.txt' for page_num in range(1, len(doc) + 1)]

def add_document(
    bucket: str, 
    group: str, 
    patient: str,
    filename: str, 
    vectorstore: PGVector, 
    embeddings: BedrockEmbeddings,
    output_bucket: str = EMBEDDING_BUCKET_NAME
) -> List[Document]:
    """
    Add a document to the vectorstore.
    
    Args:
    bucket (str): The name of the S3 bucket containing the document.
    group (str): The group ID folder in the S3 bucket.
    patient (str): The patient name and ID folder within the group.
    filename (str): The name of the document file.
    vectorstore (PGVector): The vectorstore instance.
    embeddings (BedrockEmbeddings): The embeddings instance.
    output_bucket (str, optional): The name of the S3 bucket for storing extracted data. Defaults to 'temp-extracted-data'.
    
    Returns:
    List[Document]: A list of all document chunks for this document that were added to the vectorstore.
    """
    
    output_filenames = store_doc_texts(
        bucket=bucket,
        group=group,
        patient=patient,
        filename=filename,
        output_bucket=output_bucket
    )
    this_doc_chunks = store_doc_chunks(
        bucket=output_bucket,
        filenames=output_filenames,
        vectorstore=vectorstore,
        embeddings=embeddings
    )
    
    return this_doc_chunks

def store_doc_chunks(
    bucket: str, 
    filenames: List[str],
    vectorstore: PGVector, 
    embeddings: BedrockEmbeddings
) -> List[Document]:
    """
    Store chunks of documents in the vectorstore.
    
    Args:
    bucket (str): The name of the S3 bucket containing the text files.
    filenames (List[str]): A list of keys for the text files in the bucket.
    vectorstore (PGVector): The vectorstore instance.
    embeddings (BedrockEmbeddings): The embeddings instance.
    
    Returns:
    List[Document]: A list of all document chunks for this document that were added to the vectorstore.
    """
    text_splitter = SemanticChunker(embeddings)
    this_doc_chunks = []

    for filename in filenames:
        this_uuid = str(uuid.uuid4()) # Generating one UUID for all chunks of from a specific page in the document
        output_buffer = BytesIO()
        s3.download_fileobj(bucket, filename, output_buffer)
        output_buffer.seek(0)
        doc_texts = output_buffer.read().decode('utf-8')
        doc_chunks = text_splitter.create_documents([doc_texts])
        
        head, _, _ = filename.rpartition("_page_")
        true_filename = head # Converts 'GroupCode_XXX_-_Group-Name.pdf_page_1.txt' to 'GroupCode_XXX_-_Group-Name.pdf'
        
        doc_chunks = [x for x in doc_chunks if x.page_content]
        
        for doc_chunk in doc_chunks:
            if doc_chunk:
                doc_chunk.metadata["source"] = f"s3://{bucket}/{true_filename}"
                doc_chunk.metadata["doc_id"] = this_uuid
                
            else:
                logger.warning(f"Empty chunk for the file")
        
        s3.delete_object(Bucket=bucket, Key=filename)
        
        this_doc_chunks.extend(doc_chunks)
       
    return this_doc_chunks
                
def process_documents(
    bucket: str, 
    group: str, 
    patient_id: str, 
    vectorstore: PGVector, 
    embeddings: BedrockEmbeddings,
    record_manager: SQLRecordManager,
    connection,
    removed_file_key: str = None
) -> None:
    """
    Process and add text documents from an S3 bucket to the vectorstore.
    
    Args:
    bucket (str): The name of the S3 bucket containing the text documents.
    group (str): The group ID folder in the S3 bucket.
    vectorstore (PGVector): The vectorstore instance.
    embeddings (BedrockEmbeddings): The embeddings instance.
    record_manager (SQLRecordManager): Manages list of documents in the vectorstore for indexing.
    removed_file_key (str, optional): S3 key of a deleted document whose embeddings should be removed.
    """
    if removed_file_key:
        remove_document_embeddings(removed_file_key, vectorstore, record_manager)

    paginator = s3.get_paginator('list_objects_v2')
    page_iterator = paginator.paginate(Bucket=bucket, Prefix=f"{group}/{patient_id}/documents")
    all_doc_chunks = []
    
    for page in page_iterator:
        if "Contents" not in page:
            continue  # Skip pages without any content (e.g., if the bucket is empty)
        for file in page['Contents']:
            filename = file['Key']
            if filename.endswith((".pdf", ".docx", ".pptx", ".txt", ".xlsx", ".xps", ".mobi", ".cbz")):
                file_path = f"{group}/{patient_id}/documents/{os.path.basename(filename)}"
                this_doc_chunks = []

                # Skip documents that are already ingested and still have embeddings
                current_status = get_ingestion_status(patient_id, file_path, connection)
                if current_status == "completed" and has_embeddings(record_manager, file_path):
                    continue
                
                this_doc_chunks = add_document(
                    bucket=bucket,
                    group=group,
                    patient=patient_id,
                    filename=os.path.basename(filename),
                    vectorstore=vectorstore,
                    embeddings=embeddings
                )

                all_doc_chunks.extend(this_doc_chunks)
                update_ingestion_status(patient_id, file_path, "completed", connection)
    
    if all_doc_chunks:  # Check if there are any documents to index
        idx = index(
            all_doc_chunks, 
            record_manager, 
            vectorstore, 
            cleanup="full",
            source_id_key="source"
        )
        logger.info(f"Indexing updates: \n {idx}")
    else:
        idx = index(
            [],
            record_manager, 
            vectorstore, 
            cleanup="full",
            source_id_key="source"
        )
        logger.info("No documents found for indexing.")