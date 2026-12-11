"""
Chat router for querying Rafael AI.
Restricted exclusively to authenticated users with valid Supabase Auth JWTs.
Enforces Supabase Row Level Security (RLS) and uses Supabase as the sole persistence
and conversation memory store (no local JSON files).
"""
from datetime import datetime, timezone
from typing import Any, Dict, List
from fastapi import APIRouter, Depends, HTTPException, status
from supabase import Client
from postgrest.exceptions import APIError

from API.dependencies import get_authenticated_client, get_current_user
from API.rafael_service import get_rafael
from API.schemas.chat import AskRequest, AskResponse, ChatRequest

router = APIRouter(
    tags=["Rafael AI Chat"],
)

HISTORY_CONTEXT_LIMIT = 20


def _verify_conversation_access(client: Client, conversation_id: str) -> None:
    """Verifies the conversation exists and is accessible to the caller under RLS."""
    conv_check = (
        client.table("conversations")
        .select("id")
        .eq("id", conversation_id)
        .execute()
    )
    if not conv_check.data:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Conversation '{conversation_id}' not found or access denied.",
        )


def _fetch_conversation_history(
    client: Client,
    conversation_id: str,
    limit: int = HISTORY_CONTEXT_LIMIT,
) -> List[Dict[str, Any]]:
    """
    Loads the most recent messages for a conversation from Supabase
    in chronological order (oldest -> newest), respecting RLS.
    """
    history_res = (
        client.table("messages")
        .select("role, content, created_at")
        .eq("conversation_id", conversation_id)
        .order("created_at", desc=True)
        .limit(limit)
        .execute()
    )
    rows = history_res.data or []
    rows.reverse()
    return rows


def _process_rafael_exchange(
    client: Client,
    conversation_id: str,
    user_message_text: str,
) -> AskResponse:
    """
    Shared flow for both /chat and /conversations/{id}/ask:
    1. Reads recent conversation history from Supabase.
    2. Inserts the user message in Supabase.
    3. Runs Rafael AI with the Supabase history context.
    4. Inserts Rafael's response in Supabase and updates conversation timestamp.
    """
    history_messages = _fetch_conversation_history(client, conversation_id)

    user_msg_res = (
        client.table("messages")
        .insert({
            "conversation_id": conversation_id,
            "role": "user",
            "content": user_message_text,
            "tool_used": None,
        })
        .execute()
    )
    if not user_msg_res.data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to record user message in database.",
        )
    user_message_data = user_msg_res.data[0]

    rafael = get_rafael()
    try:
        ai_reply, tool_used = rafael.ask_rafael_with_meta(
            user_message_text,
            session_id=conversation_id,
            history_messages=history_messages,
        )
    except Exception as ai_err:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Rafael AI failed to generate response: {str(ai_err)}",
        )

    assistant_msg_res = (
        client.table("messages")
        .insert({
            "conversation_id": conversation_id,
            "role": "assistant",
            "content": ai_reply,
            "tool_used": tool_used,
        })
        .execute()
    )
    if not assistant_msg_res.data:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to record Rafael response in database.",
        )
    assistant_message_data = assistant_msg_res.data[0]

    # Best-effort update of updated_at so latest active conversation stays first
    try:
        (
            client.table("conversations")
            .update({"updated_at": datetime.now(timezone.utc).isoformat()})
            .eq("id", conversation_id)
            .execute()
        )
    except Exception:
        pass

    return AskResponse(
        conversation_id=conversation_id,
        response=ai_reply,
        user_message=user_message_data,
        assistant_message=assistant_message_data,
    )


@router.post(
    "/conversations/{conversation_id}/ask",
    response_model=AskResponse,
    status_code=status.HTTP_200_OK,
    summary="Ask Rafael (Existing Conversation)",
    description="Sends a question to Rafael within an existing conversation. Loads history from Supabase, runs Rafael AI, and stores both messages under RLS.",
)
async def ask_rafael_in_conversation(
    conversation_id: str,
    payload: AskRequest,
    client: Client = Depends(get_authenticated_client),
    current_user: Dict[str, Any] = Depends(get_current_user),
) -> AskResponse:
    try:
        _verify_conversation_access(client, conversation_id)
        return _process_rafael_exchange(client, conversation_id, payload.message)
    except APIError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Database error: {e.message}",
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Unexpected error processing request: {str(e)}",
        )


@router.post(
    "/chat",
    response_model=AskResponse,
    status_code=status.HTTP_200_OK,
    summary="Direct Chat with Rafael",
    description="Convenience chat endpoint for logged-in users. Uses Supabase history for context, creates a conversation automatically if omitted, and persists both messages.",
)
async def chat_with_rafael(
    payload: ChatRequest,
    client: Client = Depends(get_authenticated_client),
    current_user: Dict[str, Any] = Depends(get_current_user),
) -> AskResponse:
    conversation_id = payload.conversation_id

    try:
        if not conversation_id:
            title = payload.title or (
                payload.message[:35] + ("..." if len(payload.message) > 35 else "")
            )
            conv_res = (
                client.table("conversations")
                .insert({
                    "title": title,
                    "user_id": current_user["id"],
                })
                .execute()
            )
            if not conv_res.data:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Failed to initialize new conversation in Supabase.",
                )
            conversation_id = conv_res.data[0]["id"]
        else:
            _verify_conversation_access(client, conversation_id)

        return _process_rafael_exchange(client, conversation_id, payload.message)

    except APIError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Database error: {e.message}",
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Unexpected error processing chat request: {str(e)}",
        )
